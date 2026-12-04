import {
	activateConsumer,
	Broker,
	BrokerClosedError,
	BrokerFactory,
	Bytes,
	Declaration,
	DeliveredMessage,
	EventId,
	FlumeInstance,
	PreparedConsumer,
	PublishRefusedError,
	RunningConsumer,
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
import { connectionOptions } from "./nats-connection";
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

interface Session {
	readonly connection: NatsConnection;
	readonly state: NatsConnectionState;
	readonly manager: JetStreamManager;
	readonly client: JetStreamClient;
}

export class NatsBroker implements Broker {
	private session?: Session;
	private connecting?: AbortController;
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

		const connecting = new AbortController();
		this.connecting = connecting;
		const abandoned = AbortSignal.any([signal, connecting.signal]);
		const dialled = this.dial();
		try {
			this.session = await untilAborted(dialled, abandoned);
		} catch (cause) {
			if (abandoned.aborted) this.closeOnArrival(dialled);
			throw cause;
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
	// once, so it never waits on the server and leaves the signal nothing to end.
	async close(): Promise<void> {
		this.connecting?.abort(new BrokerClosedError());
		await this.session?.connection.close();
		this.session = undefined;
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
		dialled
			.then((late) => late.connection.close())
			.catch((cause: unknown) => this.probe.abandonedConnectionFailed(cause));
	}

	private open(): Session {
		if (!this.session) throw new NatsBrokerNotConnectedError();
		return this.session;
	}
}
