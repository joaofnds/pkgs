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
	PublishRejectedError,
	RunningConsumer,
	Subscription,
	Topic,
	TopicDeclaration,
	TopologyEntry,
	untilAborted,
} from "@joaofnds/flume";
import {
	RedisBrokerOptions,
	validateRedisBrokerOptions,
} from "./redis-broker-options";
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
import { requireSupportedServer } from "./redis-server-version";
import { UnexpectedRedisTypeError } from "./unexpected-redis-type-error";

export function redisBroker(options: RedisBrokerOptions): BrokerFactory {
	return (instance) => new RedisBroker(instance, options);
}

export class RedisBroker implements Broker {
	private readonly control: RedisConnection;
	private readonly publishing: RedisConnection;
	private readonly transaction: RedisConnection;
	private connecting?: AbortController;

	constructor(
		readonly instance: FlumeInstance,
		private readonly options: RedisBrokerOptions,
	) {
		validateRedisBrokerOptions(options);

		this.control = this.open("control");
		this.publishing = this.open("publish");
		this.transaction = this.open("transaction");
	}

	get connected(): boolean {
		return this.connections().every((connection) => connection.isReady);
	}

	async connect(signal: AbortSignal): Promise<void> {
		const connecting = new AbortController();
		this.connecting = connecting;
		try {
			await untilAborted(
				this.establish(),
				AbortSignal.any([signal, connecting.signal]),
			);
		} finally {
			if (this.connecting === connecting) this.connecting = undefined;
		}
	}

	private async establish(): Promise<void> {
		await Promise.all(
			this.connections().map((connection) => connection.connect()),
		);

		requireSupportedServer(await this.control.info("server"));
	}

	async declare(declaration: Declaration): Promise<void> {
		const declaredAt = await this.serverTimeMs();

		for (const topic of declaration.topics)
			await this.declareTopic(topic, declaredAt);
		for (const sub of declaration.subscriptions)
			await this.declareSubscription(sub, declaredAt);
	}

	async close(signal: AbortSignal): Promise<void> {
		this.connecting?.abort(new BrokerClosedError());
		const open = this.roles().filter(({ connection }) => connection.isOpen);
		for (const { connection } of open)
			if (!connection.isReady) connection.destroy();

		const ready = open.filter(({ connection }) => connection.isReady);
		try {
			await untilAborted(
				Promise.all(ready.map(({ connection }) => connection.close())),
				signal,
			);
		} catch (cause) {
			if (!signal.aborted) throw cause;
			const draining = ready.filter(({ connection }) => connection.isReady);
			for (const { connection } of draining) connection.destroy();
			if (draining.length > 0)
				throw new CloseIncompleteError({
					outstanding: draining.map(({ name }) => name),
					cause,
				});
		}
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
		return this.roles().map(({ connection }) => connection);
	}

	private roles(): { name: string; connection: RedisConnection }[] {
		return [
			{
				name: connectionName(this.instance, "control"),
				connection: this.control,
			},
			{
				name: connectionName(this.instance, "publish"),
				connection: this.publishing,
			},
			{
				name: connectionName(this.instance, "transaction"),
				connection: this.transaction,
			},
		];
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
