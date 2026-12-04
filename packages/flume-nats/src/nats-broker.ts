import {
	activateConsumer,
	Broker,
	BrokerClosedError,
	BrokerFactory,
	Bytes,
	CloseIncompleteError,
	Declaration,
	DeliveredMessage,
	EventId,
	FlumeInstance,
	PreparedConsumer,
	PublishRefusedError,
	RunningConsumer,
	reconnectDelayMs,
	Subscription,
	Topic,
	TopicDeclaration,
	TopologyEntry,
	untilAborted,
} from "@joaofnds/flume";
import {
	AckPolicy,
	DeliverPolicy,
	DiscardPolicy,
	JetStreamApiCodes,
	JetStreamApiError,
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
	RetentionPolicy,
} from "@nats-io/jetstream";
import { connect, NatsConnection, nanos } from "@nats-io/transport-node";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import { NatsBrokerAlreadyConnectedError } from "./nats-broker-already-connected-error";
import { NatsBrokerNotConnectedError } from "./nats-broker-not-connected-error";
import {
	NatsBrokerOptions,
	validateNatsBrokerOptions,
} from "./nats-broker-options";
import { NatsCompetingConsumer } from "./nats-competing-consumer";
import { connectionOptions, isPermanentDialError } from "./nats-connection";
import { NatsConnectionState } from "./nats-connection-state";
import {
	consumerName,
	subscriptionEntrySubject,
	TOPOLOGY_STREAM,
	topicEntrySubject,
	topicStreamName,
	topicSubject,
} from "./nats-names";
import { ServerTimeMissingError } from "./server-time-missing-error";

export function natsBroker(options: NatsBrokerOptions): BrokerFactory {
	return (instance) => new NatsBroker(instance, options);
}

interface Connecting {
	readonly controller: AbortController;
	readonly attempt: Promise<void>;
}

interface Session {
	readonly connection: NatsConnection;
	readonly state: NatsConnectionState;
	readonly manager: JetStreamManager;
	readonly client: JetStreamClient;
}

export class NatsBroker implements Broker {
	private session?: Session;
	private connecting?: Connecting;
	private readonly lateDials = new Set<Promise<void>>();
	private readonly probe: GuardedBrokerProbe;

	constructor(
		readonly instance: FlumeInstance,
		private readonly options: NatsBrokerOptions,
	) {
		validateNatsBrokerOptions(options);

		this.probe = new GuardedBrokerProbe(
			options.probe ?? new LoggingBrokerProbe(),
		);
	}

	get connected(): boolean {
		return this.session?.state.connected ?? false;
	}

	async connect(signal: AbortSignal): Promise<void> {
		if (this.connecting || this.session)
			throw new NatsBrokerAlreadyConnectedError();

		const controller = new AbortController();
		const attempt = this.dialUntilConnected(
			AbortSignal.any([signal, controller.signal]),
		);
		this.connecting = { controller, attempt: attempt.catch(() => {}) };
		try {
			await attempt;
		} finally {
			this.connecting = undefined;
		}
	}

	async declare(declaration: Declaration): Promise<void> {
		const declaredAt = await this.declareRecordStream();

		for (const topic of declaration.topics)
			await this.declareTopic(topic, declaredAt);
		for (const sub of declaration.subscriptions)
			await this.declareSubscription(sub, declaredAt);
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
		if (this.lateDials.size === 0) return;

		try {
			await untilAborted(Promise.all(this.lateDials), signal);
		} catch (cause) {
			throw new CloseIncompleteError({
				outstanding: this.options.servers,
				cause,
			});
		}
	}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		if (!this.session?.state.connected)
			throw new PublishRefusedError("disconnected", eventId);

		await this.session.client.publish(topicSubject(topic), body, {
			expect: { streamName: topicStreamName(topic) },
		});
	}

	async consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		return activateConsumer(await this.prepare(sub, deliver));
	}

	async prepare(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		const session = this.open();
		const consumer = await session.client.consumers.get(
			topicStreamName(sub.topic),
			consumerName(sub),
		);
		return new NatsCompetingConsumer(
			sub,
			deliver,
			consumer,
			session.state,
			this.instance,
		);
	}

	private async declareRecordStream(): Promise<number> {
		const info = await this.open().manager.streams.add({
			name: TOPOLOGY_STREAM,
			subjects: [`${TOPOLOGY_STREAM}.>`],
			max_msgs_per_subject: 1,
			discard: DiscardPolicy.New,
			allow_direct: true,
		});
		if (info.ts === undefined)
			throw new ServerTimeMissingError(TOPOLOGY_STREAM);
		return Date.parse(info.ts);
	}

	private async declareTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): Promise<void> {
		await this.open().manager.streams.add({
			name: topicStreamName(declaration.topic),
			subjects: [topicSubject(declaration.topic)],
			retention: RetentionPolicy.Interest,
			discard: DiscardPolicy.New,
			allow_direct: true,
		});
		await this.writeEntry(
			topicEntrySubject(declaration.topic),
			TopologyEntry.forTopic(declaration, declaredAt),
		);
	}

	private async declareSubscription(
		sub: Subscription,
		declaredAt: number,
	): Promise<void> {
		await this.open().manager.consumers.add(topicStreamName(sub.topic), {
			durable_name: consumerName(sub),
			ack_policy: AckPolicy.Explicit,
			ack_wait: nanos(sub.leaseMs),
			deliver_policy: DeliverPolicy.New,
			max_deliver: -1,
		});
		await this.writeEntry(
			subscriptionEntrySubject(sub),
			TopologyEntry.forSubscription(sub, declaredAt),
		);
	}

	private async writeEntry(
		subject: string,
		entry: TopologyEntry,
	): Promise<void> {
		try {
			await this.open().client.publish(subject, entry.encode(), {
				expect: { lastSubjectSequence: 0 },
			});
		} catch (cause) {
			if (
				!(cause instanceof JetStreamApiError) ||
				cause.code !== JetStreamApiCodes.StreamWrongLastSequence
			)
				throw cause;
		}
	}

	private async dialUntilConnected(signal: AbortSignal): Promise<void> {
		for (let failures = 0; ; failures++) {
			signal.throwIfAborted();
			const dialled = this.dial();
			try {
				this.session = await untilAborted(dialled, signal);
				this.probe.connected();
				return;
			} catch (cause) {
				if (signal.aborted) {
					this.closeOnArrival(dialled);
					throw signal.reason;
				}
				if (isPermanentDialError(cause)) throw cause;
			}
			await this.wait(reconnectDelayMs(this.instance.random, failures), signal);
		}
	}

	private async wait(delayMs: number, signal: AbortSignal): Promise<void> {
		const elapsed = Promise.withResolvers<void>();
		const cancel = this.instance.clock.after(delayMs, elapsed.resolve);
		try {
			await untilAborted(elapsed.promise, signal);
		} finally {
			cancel();
		}
	}

	private async dial(): Promise<Session> {
		const connection = await connect(
			connectionOptions(this.options, this.instance.random),
		);
		const state = new NatsConnectionState(connection.status(), this.probe);
		try {
			return {
				connection,
				state,
				manager: await jetstreamManager(connection),
				client: jetstream(connection),
			};
		} catch (cause) {
			await connection.close();
			throw cause;
		}
	}

	private closeOnArrival(dialled: Promise<Session>): void {
		const closing = dialled
			.then((late) => late.connection.close())
			.catch((cause: unknown) => this.probe.abandonedConnectionFailed(cause))
			.finally(() => this.lateDials.delete(closing));
		this.lateDials.add(closing);
	}

	private open(): Session {
		if (!this.session) throw new NatsBrokerNotConnectedError();
		return this.session;
	}
}
