import {
	activateConsumer,
	Broker,
	BrokerFactory,
	Bytes,
	Declaration,
	DeliveredMessage,
	EventId,
	FlumeInstance,
	PreparedConsumer,
	PublishRefusedError,
	PublishRejectedError,
	RunningConsumer,
	Subscription,
	Topic,
	TopicDeclaration,
	TopologyEntry,
	untilAborted,
} from "@joaofnds/flume";
import { RedisCompetingConsumer } from "./redis-competing-consumer";
import {
	isErrorCode,
	openConnection,
	openReadingConnection,
	RedisConnection,
} from "./redis-connection";
import {
	ConnectionRole,
	connectionName,
	readingConnectionName,
} from "./redis-connection-names";
import {
	ENVELOPE_FIELD,
	groupName,
	subscriptionEntryKey,
	subscriptionIndexKey,
	topicEntryKey,
	topicStreamKey,
} from "./redis-keys";
import { UnexpectedRedisTypeError } from "./unexpected-redis-type-error";

export interface RedisBrokerOptions {
	readonly url: string;
}

export function redisBroker(options: RedisBrokerOptions): BrokerFactory {
	return (instance) => new RedisBroker(instance, options);
}

export class RedisBroker implements Broker {
	private readonly control: RedisConnection;
	private readonly publishing: RedisConnection;
	private readonly transaction: RedisConnection;

	constructor(
		readonly instance: FlumeInstance,
		private readonly options: RedisBrokerOptions,
	) {
		this.control = this.open("control");
		this.publishing = this.open("publish");
		this.transaction = this.open("transaction");
	}

	get connected(): boolean {
		return this.connections().every((connection) => connection.isReady);
	}

	async connect(signal: AbortSignal): Promise<void> {
		await untilAborted(
			Promise.all(this.connections().map((connection) => connection.connect())),
			signal,
		);
	}

	async declare(declaration: Declaration): Promise<void> {
		const declaredAt = await this.serverTimeMs();

		for (const topic of declaration.topics)
			await this.declareTopic(topic, declaredAt);
		for (const sub of declaration.subscriptions)
			await this.declareSubscription(sub, declaredAt);
	}

	async close(): Promise<void> {
		const open = this.connections().filter((connection) => connection.isOpen);
		for (const dialling of open.filter((connection) => !connection.isReady))
			dialling.destroy();

		await Promise.all(
			open
				.filter((connection) => connection.isReady)
				.map((connection) => connection.close()),
		);
	}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		if (!this.publishing.isReady)
			throw new PublishRefusedError("disconnected", eventId);

		const id = await this.publishing.xAddNoMkStream(
			topicStreamKey(topic),
			"*",
			{
				[ENVELOPE_FIELD]: Buffer.from(
					body.buffer,
					body.byteOffset,
					body.byteLength,
				),
			},
		);

		if (id === null) throw new PublishRejectedError("lost", eventId);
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
		return new RedisCompetingConsumer(
			sub,
			deliver,
			openReadingConnection({
				url: this.options.url,
				name: readingConnectionName(this.instance, sub),
				random: this.instance.random,
			}),
			this.control,
			this.instance,
		);
	}

	private open(role: ConnectionRole): RedisConnection {
		return openConnection({
			url: this.options.url,
			name: connectionName(this.instance, role),
			random: this.instance.random,
		});
	}

	private connections(): RedisConnection[] {
		return [this.control, this.publishing, this.transaction];
	}

	private async declareTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): Promise<void> {
		await this.createStream(topicStreamKey(declaration.topic));
		await this.writeEntry(
			topicEntryKey(declaration.topic),
			TopologyEntry.forTopic(declaration, declaredAt),
		);
	}

	private async declareSubscription(
		sub: Subscription,
		declaredAt: number,
	): Promise<void> {
		await this.createGroup(topicStreamKey(sub.topic), groupName(sub));
		await this.control.sAdd(subscriptionIndexKey(sub.topic), groupName(sub));
		await this.writeEntry(
			subscriptionEntryKey(sub),
			TopologyEntry.forSubscription(sub, declaredAt),
		);
	}

	private async createStream(key: string): Promise<void> {
		try {
			await this.control.xAdd(
				key,
				"0-1",
				{ flume: "declared" },
				{ TRIM: { strategy: "MAXLEN", strategyModifier: "=", threshold: 0 } },
			);
		} catch (cause) {
			const type = await this.control.type(key);
			if (type !== "stream")
				throw new UnexpectedRedisTypeError(key, type, cause);
		}
	}

	private async createGroup(stream: string, group: string): Promise<void> {
		try {
			await this.control.xGroupCreate(stream, group, "$");
		} catch (cause) {
			if (!isErrorCode(cause, "BUSYGROUP")) throw cause;
		}
	}

	private async writeEntry(key: string, entry: TopologyEntry): Promise<void> {
		await this.transaction.set(key, Buffer.from(entry.encode()), {
			condition: "NX",
		});
	}

	private async serverTimeMs(): Promise<number> {
		const [seconds, micros] = await this.control.time();
		return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
	}
}
