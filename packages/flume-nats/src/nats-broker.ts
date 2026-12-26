import {
	BrokerClosedError,
	BrokerFactory,
	Bytes,
	ConsoleProbeLogger,
	DeliveryMode,
	EventId,
	SystemClock,
	Topic,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import {
	Broker,
	ConsumerTerms,
	DeliveredMessage,
	FlumeInstance,
	ParkingStore,
	PreparedConsumer,
	RetentionSweep,
	retryUntilAborted,
	Subscription,
} from "@joaofnds/flume/adapter";
import { Authenticator, connect } from "@nats-io/transport-node";

import { AnsweredRequests } from "./answered-requests";
import { ConsumerPulls, PullKind } from "./consumer-pulls";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { NatsSession } from "./jetstream-session";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import { NatsBrokerAlreadyConnectedError } from "./nats-broker-already-connected-error";
import {
	NatsBrokerOptions,
	ObservedNatsBrokerOptions,
	validateNatsBrokerOptions,
} from "./nats-broker-options";
import { isPermanentDialError } from "./nats-connection";
import { NatsConsumer } from "./nats-consumer";
import { NatsDialler } from "./nats-dialler";
import {
	positionName,
	pullSubject,
	redriveStreamName,
	topicStreamName,
} from "./nats-names";
import { NatsParkingPublisher } from "./nats-parking-publisher";
import { NatsParkingStore } from "./nats-parking-store";
import { NatsPublisher } from "./nats-publisher";
import { NatsRetentionSweep } from "./nats-retention-sweep";
import { NatsTopologyStore } from "./nats-topology-store";
import { PulledStream, PulledStreams } from "./pull-source";
import { StreamPublisher } from "./stream-publisher";
import { withLastCredentials } from "./with-last-credentials";

export function natsBroker(options: NatsBrokerOptions): BrokerFactory {
	const probe =
		options.probe === undefined
			? new LoggingBrokerProbe(
					new ConsoleProbeLogger(console, new SystemClock()),
				)
			: options.probe;

	return (instance) => new NatsBroker(instance, { ...options, probe }, connect);
}

function authenticatorsOf(
	authenticator: NatsBrokerOptions["authenticator"],
): readonly Authenticator[] {
	if (authenticator === undefined) return [];
	if (typeof authenticator === "function") return [authenticator];

	return authenticator;
}

interface Connecting {
	readonly controller: AbortController;
	readonly attempt: Promise<unknown>;
}

export class NatsBroker implements Broker {
	private session?: NatsSession;
	readonly topology: NatsTopologyStore;
	readonly parking: ParkingStore;
	readonly retention: RetentionSweep;
	private connecting?: Connecting;
	private lastDialFailure: unknown;
	private readonly probe: GuardedBrokerProbe;
	private readonly dialler: NatsDialler;
	private readonly streams: StreamPublisher;
	private readonly publisher: NatsPublisher;
	private readonly requests: AnsweredRequests;

	constructor(
		private readonly instance: FlumeInstance,
		options: ObservedNatsBrokerOptions,
		dialServer: typeof connect,
	) {
		validateNatsBrokerOptions(options);

		const {
			servers,
			authenticator,
			replicas,
			probe,
			deduplication = false,
		} = options;

		this.probe = new GuardedBrokerProbe(probe);
		this.dialler = new NatsDialler(
			dialServer,
			{
				servers: Array.from(servers),
				authenticators: authenticatorsOf(authenticator).map((each) =>
					withLastCredentials(each, this.probe),
				),
			},
			instance,
			this.probe,
		);
		this.streams = new StreamPublisher(() => this.open(), instance);
		this.publisher = new NatsPublisher({
			maybeSession: () => this.session,
			streams: this.streams,
			deduplication,
		});
		this.requests = new AnsweredRequests(
			() => this.open().connection,
			instance,
		);
		this.topology = new NatsTopologyStore({
			session: () => this.open(),
			replicas,
			instance,
		});
		this.parking = new NatsParkingStore(
			() => this.open(),
			this.streams,
			instance,
		);
		this.retention = new NatsRetentionSweep(() => this.open(), instance);
	}

	get connected(): boolean {
		return this.session?.state.connected ?? false;
	}

	get dialFailure(): unknown {
		return this.session?.state.dialFailure ?? this.lastDialFailure;
	}

	async connect(signal: AbortSignal): Promise<void> {
		if (this.connecting || this.session) {
			throw new NatsBrokerAlreadyConnectedError();
		}

		const controller = new AbortController();
		const attempt = this.establish(
			AbortSignal.any([signal, controller.signal]),
		);

		this.connecting = { controller, attempt: Promise.allSettled([attempt]) };

		try {
			await attempt;
		} finally {
			this.connecting = undefined;
		}
	}

	async close(signal: AbortSignal): Promise<void> {
		const connecting = this.connecting;

		connecting?.controller.abort(new BrokerClosedError());
		await connecting?.attempt;

		const session = this.session;
		this.session = undefined;
		if (session) this.dialler.close(session);

		await this.dialler.untilClosed(signal);
	}

	publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		return this.publisher.publish(topic, body, eventId);
	}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		signal.throwIfAborted();

		const session = this.open();

		return new NatsConsumer({
			sub,
			terms,
			deliver,
			streams: this.pulledStreams(session, sub),
			connection: session.state,
			instance: this.instance,
			parking: new NatsParkingPublisher(this.streams),
			deletePosition: () => this.topology.deleteOwnPosition(sub),
		});
	}

	private pulledStreams(
		session: NatsSession,
		sub: Subscription,
	): PulledStreams {
		const topic = this.pulledStream(session, sub, {
			stream: topicStreamName(sub.topic),
			kind: "waiting",
		});

		if (sub.delivery === DeliveryMode.Broadcast) return { topic };

		return {
			topic,
			redrive: this.pulledStream(session, sub, {
				stream: redriveStreamName(sub.topic),
				kind: "ready",
			}),
		};
	}

	private pulledStream(
		{ connection, manager, settlements }: NatsSession,
		sub: Subscription,
		{ stream, kind }: { readonly stream: string; readonly kind: PullKind },
	): PulledStream {
		const { clock, id } = this.instance;
		const consumer = positionName(sub, id);

		return {
			stream,
			source: new ConsumerPulls({
				connection,
				settlements,
				subject: pullSubject({ stream, consumer }),
				kind,
				clock,
				lookup: () =>
					this.requests.untilFound(() =>
						manager.consumers.info(stream, consumer),
					),
			}),
		};
	}

	private async establish(signal: AbortSignal): Promise<void> {
		this.lastDialFailure = undefined;
		this.session = await retryUntilAborted({
			attempt: () => this.dialler.dial(signal),
			isPermanent: isPermanentDialError,
			failed: (cause) => {
				this.lastDialFailure = cause;
				this.probe.dialFailed(cause);
			},
			clock: this.instance.clock,
			random: this.instance.random,
			signal,
		});
		this.lastDialFailure = undefined;
		this.probe.connected();
	}

	private open(): NatsSession {
		if (!this.session) throw new TopologyReadRefusedError("disconnected");

		return this.session;
	}
}
