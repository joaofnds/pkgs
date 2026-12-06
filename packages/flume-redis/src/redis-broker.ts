import {
	activateConsumer,
	Broker,
	BrokerClosedError,
	BrokerFactory,
	Bytes,
	CloseIncompleteError,
	ConsumerTerms,
	DeliveredMessage,
	EventId,
	FlumeInstance,
	ParkingStore,
	PreparedConsumer,
	PublishRefusedError,
	PublishRejectedError,
	RetentionSweep,
	RunningConsumer,
	Subscription,
	Topic,
	TopologyStore,
	untilAborted,
} from "@joaofnds/flume";
import { ErrorReply } from "redis";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import {
	RedisBrokerOptions,
	validateRedisBrokerOptions,
} from "./redis-broker-options";
import { RedisCompetingConsumer } from "./redis-competing-consumer";
import {
	createConnection,
	createReadingConnection,
	isErrorCode,
	RedisConnection,
} from "./redis-connection";
import {
	ConnectionRole,
	connectionName,
	readingConnectionName,
} from "./redis-connection-names";
import { RedisConnectionState } from "./redis-connection-state";
import { ENVELOPE_FIELD, topicStreamKey } from "./redis-keys";
import { RedisParkingStore } from "./redis-parking-store";
import { RedisRetentionSweep } from "./redis-retention-sweep";
import { requireSupportedServer } from "./redis-server-version";
import { RedisTopologyStore } from "./redis-topology-store";
import { RedisTransactions } from "./redis-transactions";
import { NODE_SIZE_SETTINGS, requireBoundedNodeSize } from "./stream-node-size";

export function redisBroker(options: RedisBrokerOptions): BrokerFactory {
	return (instance) => new RedisBroker(instance, options);
}

interface NamedConnection {
	readonly name: string;
	readonly connection: RedisConnection;
}

export class RedisBroker implements Broker {
	private readonly control: RedisConnection;
	private readonly publishing: RedisConnection;
	private readonly transactions: RedisTransactions;
	readonly topology: TopologyStore;
	readonly parking: ParkingStore;
	readonly retention: RetentionSweep;
	private readonly named: readonly NamedConnection[];
	private readonly probe: GuardedBrokerProbe;
	private readonly state: RedisConnectionState;
	private connecting?: AbortController;

	constructor(
		readonly instance: FlumeInstance,
		private readonly options: RedisBrokerOptions,
	) {
		validateRedisBrokerOptions(options);

		const control = this.connectionFor("control");
		const publishing = this.connectionFor("publish");
		const transaction = this.connectionFor("transaction");
		this.named = [control, publishing, transaction];
		this.control = control.connection;
		this.publishing = publishing.connection;
		this.transactions = new RedisTransactions(transaction.connection);
		this.topology = new RedisTopologyStore(this.control, this.transactions);
		this.parking = new RedisParkingStore(this.control, this.transactions);
		this.retention = new RedisRetentionSweep(
			this.control,
			this.transactions,
			instance.id,
		);
		this.probe = new GuardedBrokerProbe(
			options.probe ?? new LoggingBrokerProbe(),
		);
		this.state = new RedisConnectionState(this.connections(), this.probe);
	}

	get connected(): boolean {
		return this.state.connected;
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
		await this.requireBoundedNodeSize();
		this.state.follow();
	}

	/** A server may refuse `CONFIG GET` to these credentials, as managed services do, and then only the sweep's own count bounds what an unchecked node size costs. */
	private async requireBoundedNodeSize(): Promise<void> {
		try {
			requireBoundedNodeSize(
				await this.control.configGet([...NODE_SIZE_SETTINGS]),
			);
		} catch (cause) {
			if (!(cause instanceof ErrorReply)) throw cause;
			this.probe.nodeSizeUnknown(cause);
		}
	}

	async close(signal: AbortSignal): Promise<void> {
		this.connecting?.abort(new BrokerClosedError());
		this.state.unfollow();

		const open = this.named.filter(({ connection }) => connection.isOpen);
		for (const { connection } of open)
			if (!connection.isReady) connection.destroy();

		const ready = open.filter(({ connection }) => connection.isReady);
		try {
			await untilAborted(
				Promise.all(
					ready.map(({ connection }) => closeAfterReplies(connection)),
				),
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

		const id = await this.publishing
			.xAddNoMkStream(topicStreamKey(topic), "*", {
				[ENVELOPE_FIELD]: Buffer.from(
					body.buffer,
					body.byteOffset,
					body.byteLength,
				),
			})
			.catch((cause: unknown) => {
				if (isErrorCode(cause, "NOPERM"))
					throw new PublishRejectedError("permission", eventId, cause);
				throw cause;
			});

		if (id === null) throw new PublishRejectedError("lost", eventId);
	}

	async consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		return activateConsumer(
			await this.prepare(
				sub,
				{ leaseMs: sub.leaseMs, removesAcknowledged: false },
				deliver,
			),
		);
	}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		return new RedisCompetingConsumer(
			sub,
			terms,
			deliver,
			createReadingConnection({
				url: this.options.url,
				name: readingConnectionName(this.instance, sub),
				random: this.instance.random,
			}),
			this.control,
			this.transactions,
			this.instance,
		);
	}

	private connectionFor(role: ConnectionRole): NamedConnection {
		const name = connectionName(this.instance, role);
		const connection = createConnection({
			url: this.options.url,
			name,
			random: this.instance.random,
		});
		return { name, connection };
	}

	private connections(): RedisConnection[] {
		return this.named.map(({ connection }) => connection);
	}
}

async function closeAfterReplies(connection: RedisConnection): Promise<void> {
	await connection.ping().catch(() => {});
	if (connection.isOpen) connection.destroy();
}
