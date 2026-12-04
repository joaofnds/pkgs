import {
	activateConsumer,
	Broker,
	BrokerFactory,
	Bytes,
	ConsumerLifetime,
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
import {
	Authenticator,
	connect,
	NatsConnection,
	nanos,
} from "@nats-io/transport-node";
import { NatsBrokerAlreadyConnectedError } from "./nats-broker-already-connected-error";
import { NatsBrokerNotConnectedError } from "./nats-broker-not-connected-error";
import { NatsCompetingConsumer } from "./nats-competing-consumer";
import {
	consumerName,
	subscriptionEntrySubject,
	TOPOLOGY_STREAM,
	topicEntrySubject,
	topicStreamName,
	topicSubject,
} from "./nats-names";
import { ServerTimeMissingError } from "./server-time-missing-error";

export interface NatsBrokerOptions {
	readonly servers: readonly string[];
	readonly authenticator?: Authenticator | Authenticator[];
}

export function natsBroker(options: NatsBrokerOptions): BrokerFactory {
	return (instance) => new NatsBroker(instance, options);
}

interface Session {
	readonly connection: NatsConnection;
	readonly manager: JetStreamManager;
	readonly client: JetStreamClient;
}

export class NatsBroker implements Broker {
	readonly lifetime = new ConsumerLifetime().observation;
	private session?: Session;
	private dialling = false;

	constructor(
		readonly instance: FlumeInstance,
		private readonly options: NatsBrokerOptions,
	) {}

	async connect(): Promise<void> {
		if (this.dialling || this.session)
			throw new NatsBrokerAlreadyConnectedError();

		this.dialling = true;
		try {
			this.session = await this.dial();
		} finally {
			this.dialling = false;
		}
	}

	async declare(declaration: Declaration): Promise<void> {
		const declaredAt = await this.declareRecordStream();

		for (const topic of declaration.topics)
			await this.declareTopic(topic, declaredAt);
		for (const sub of declaration.subscriptions)
			await this.declareSubscription(sub, declaredAt);
	}

	async close(): Promise<void> {
		await this.session?.connection.close();
		this.session = undefined;
	}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		if (!this.session) throw new PublishRefusedError("disconnected", eventId);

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
		const consumer = await this.open().client.consumers.get(
			topicStreamName(sub.topic),
			consumerName(sub),
		);
		return new NatsCompetingConsumer(sub, deliver, consumer);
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
		const connection = await connect({
			servers: [...this.options.servers],
			authenticator: this.options.authenticator,
		});
		try {
			return {
				connection,
				manager: await jetstreamManager(connection),
				client: jetstream(connection),
			};
		} catch (cause) {
			await connection.close();
			throw cause;
		}
	}

	private open(): Session {
		if (!this.session) throw new NatsBrokerNotConnectedError();
		return this.session;
	}
}
