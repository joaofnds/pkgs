import {
	Broker,
	BrokerClosedError,
	BrokerFactory,
	Bytes,
	ConsoleProbeLogger,
	ConsumerTerms,
	DeliveredMessage,
	DeliveryMode,
	EventId,
	FlumeInstance,
	ParkingStore,
	PreparedConsumer,
	RetentionSweep,
	retryUntilAborted,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { connect } from "@nats-io/transport-node";
import { ConsumerPulls, PullKind } from "./consumer-pulls";
import { flushed } from "./flushed";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { untilAnswered } from "./jetstream-answers";
import { NatsSession } from "./jetstream-session";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import { NatsBrokerAlreadyConnectedError } from "./nats-broker-already-connected-error";
import { NatsBrokerNotConnectedError } from "./nats-broker-not-connected-error";
import {
	NatsBrokerOptions,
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
import { Route, Routes } from "./pull-source";

export function natsBroker(options: NatsBrokerOptions): BrokerFactory {
	return (instance) => new NatsBroker(instance, options, connect);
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
	private readonly probe: GuardedBrokerProbe;
	private readonly dialler: NatsDialler;
	private readonly publisher: NatsPublisher;

	constructor(
		readonly instance: FlumeInstance,
		options: NatsBrokerOptions,
		dialServer: typeof connect,
	) {
		validateNatsBrokerOptions(options);

		const { servers, authenticator, deduplication = false } = options;

		this.probe = new GuardedBrokerProbe(
			options.probe ?? new LoggingBrokerProbe(new ConsoleProbeLogger(console)),
		);
		this.dialler = new NatsDialler(
			dialServer,
			{ servers: [...servers], authenticator },
			instance.random,
			this.probe,
		);
		this.publisher = new NatsPublisher({
			session: () => this.session,
			deduplication,
			instance,
		});
		this.topology = new NatsTopologyStore({
			session: () => this.open(),
			replicas: options.replicas,
			instance,
		});
		this.parking = new NatsParkingStore(() => this.open(), instance);
		this.retention = new NatsRetentionSweep(() => this.open(), instance);
	}

	get connected(): boolean {
		return this.session?.state.connected ?? false;
	}

	async connect(signal: AbortSignal): Promise<void> {
		if (this.connecting || this.session)
			throw new NatsBrokerAlreadyConnectedError();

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

	// The driver's close skips the outbound flush and destroys the socket at
	// once, so the signal bounds only the wait on a dial still in flight, which
	// the driver gives no way to end and which closes on arrival.
	async close(signal: AbortSignal): Promise<void> {
		const connecting = this.connecting;

		connecting?.controller.abort(new BrokerClosedError());
		await connecting?.attempt;
		await this.session?.connection.close();
		this.session = undefined;
		await this.dialler.untilAbandonedClosed(signal);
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
		const session = this.open();
		const routes = await this.routes(session, sub, signal);

		return new NatsConsumer({
			sub,
			terms,
			deliver,
			routes,
			connection: session.state,
			instance: this.instance,
			flush: () => flushed(session.connection),
			parking: new NatsParkingPublisher(
				session.client,
				session.manager.streams,
			),
			deletePosition: () => this.topology.deleteOwnPosition(sub),
		});
	}

	private async routes(
		session: NatsSession,
		sub: Subscription,
		signal: AbortSignal,
	): Promise<Routes> {
		const topic = await this.route(
			session,
			sub,
			{ stream: topicStreamName(sub.topic), kind: "waiting" },
			signal,
		);

		if (sub.delivery === DeliveryMode.Broadcast) return { topic };

		return {
			topic,
			redrive: await this.route(
				session,
				sub,
				{ stream: redriveStreamName(sub.topic), kind: "ready" },
				signal,
			),
		};
	}

	private async route(
		session: NatsSession,
		sub: Subscription,
		{ stream, kind }: { readonly stream: string; readonly kind: PullKind },
		signal: AbortSignal,
	): Promise<Route> {
		const { clock, random, id } = this.instance;
		const consumer = positionName(sub, id);
		const lookup = () => session.manager.consumers.info(stream, consumer);

		await untilAnswered(lookup, { clock, random, signal });

		return {
			stream,
			source: new ConsumerPulls({
				connection: session.connection,
				subject: pullSubject({ stream, consumer }),
				kind,
				clock,
				lookup,
			}),
		};
	}

	private async establish(signal: AbortSignal): Promise<void> {
		this.session = await retryUntilAborted({
			attempt: () => this.dialler.dial(signal),
			isPermanent: isPermanentDialError,
			failed: (cause) => this.probe.dialFailed(cause),
			clock: this.instance.clock,
			random: this.instance.random,
			signal,
		});

		this.probe.connected();
	}

	private open(): NatsSession {
		if (!this.session) throw new NatsBrokerNotConnectedError();

		return this.session;
	}
}
