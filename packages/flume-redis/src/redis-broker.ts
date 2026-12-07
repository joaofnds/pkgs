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
	MemoryUse,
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
import { checkConfirmation } from "./confirmation-start-check";
import { emitDeduplicated } from "./deduplicated-emit";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import { publishFailureOf } from "./publish-failure";
import {
	confirmationSetting,
	DEFAULT_DEDUPLICATION_CONNECTIONS,
	RedisBrokerOptions,
	RedisConfirmation,
	validateRedisBrokerOptions,
} from "./redis-broker-options";
import {
	createConnection,
	createReadingConnection,
	RedisConnection,
} from "./redis-connection";
import {
	connectionName,
	deduplicationConnectionName,
	readingConnectionName,
} from "./redis-connection-names";
import { RedisConnectionState } from "./redis-connection-state";
import { RedisConsumer } from "./redis-consumer";
import { RedisDeduplicationPool } from "./redis-deduplication-pool";
import { ENVELOPE_FIELD, topicStreamKey } from "./redis-keys";
import { RedisMemoryGuard } from "./redis-memory-guard";
import { RedisParkingStore } from "./redis-parking-store";
import { RedisRetentionSweep } from "./redis-retention-sweep";
import { requireSupportedServer } from "./redis-server-version";
import { RedisTopologyStore } from "./redis-topology-store";
import { RedisTransactions } from "./redis-transactions";
import { NODE_SIZE_SETTINGS, requireBoundedNodeSize } from "./stream-node-size";
import { confirmationOf, WriteConfirmation } from "./write-confirmation";

export function redisBroker(options: RedisBrokerOptions): BrokerFactory {
	return (instance) => new RedisBroker(instance, options);
}

interface NamedConnection {
	readonly name: string;
	readonly connection: RedisConnection;
}

type Publishing =
	| {
			readonly deduplicated: false;
			readonly connection: RedisConnection;
			readonly confirmation: WriteConfirmation;
	  }
	| {
			readonly deduplicated: true;
			readonly pool: RedisDeduplicationPool<RedisConnection>;
	  };

export class RedisBroker implements Broker {
	private readonly control: RedisConnection;
	private readonly publishing: Publishing;
	private readonly transactions: RedisTransactions;
	readonly topology: TopologyStore;
	readonly parking: ParkingStore;
	readonly retention: RetentionSweep;
	private readonly named: readonly NamedConnection[];
	private readonly probe: GuardedBrokerProbe;
	private readonly state: RedisConnectionState;
	private readonly memoryGuard: RedisMemoryGuard;
	private readonly url: string;
	private readonly confirm: RedisConfirmation;
	private connecting?: AbortController;

	constructor(
		readonly instance: FlumeInstance,
		options: RedisBrokerOptions,
	) {
		validateRedisBrokerOptions(options);
		this.url = options.url;
		this.confirm = confirmationSetting(options.confirm);

		const control = this.connectionFor(connectionName(instance, "control"));
		const publishing = this.publishingConnections(options);
		const transaction = this.connectionFor(
			connectionName(instance, "transaction"),
		);
		this.named = [control, ...publishing.named, transaction];
		this.control = control.connection;
		this.publishing = publishing.publishing;
		this.transactions = new RedisTransactions(transaction.connection);
		this.topology = new RedisTopologyStore(
			this.control,
			this.transactions,
			instance.id,
		);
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
		this.memoryGuard = new RedisMemoryGuard(
			() => this.control.sendCommand(["INFO", "memory", "persistence"]),
			instance.clock,
			this.probe,
		);
	}

	get connected(): boolean {
		return this.state.connected;
	}

	get memory(): MemoryUse | undefined {
		return this.memoryGuard.memory;
	}

	async connect(signal: AbortSignal): Promise<void> {
		const connecting = new AbortController();
		this.connecting = connecting;
		try {
			const establishing = AbortSignal.any([signal, connecting.signal]);
			await untilAborted(this.establish(establishing), establishing);
		} finally {
			if (this.connecting === connecting) this.connecting = undefined;
		}
	}

	private async establish(signal: AbortSignal): Promise<void> {
		await Promise.all(
			this.connections().map((connection) => connection.connect()),
		);

		requireSupportedServer(await this.control.info("server"));
		await this.requireBoundedNodeSize();
		await checkConfirmation(this.control, this.confirm, this.probe);
		await this.memoryGuard.start(signal);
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
		this.memoryGuard.stop();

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
		const fields = {
			[ENVELOPE_FIELD]: Buffer.from(
				body.buffer,
				body.byteOffset,
				body.byteLength,
			),
		};
		this.memoryGuard.refuse(eventId);
		if (this.publishing.deduplicated)
			return this.publishing.pool.run((connection) =>
				emitDeduplicated(
					connection,
					confirmationOf(connection, this.confirm),
					this.instance.clock,
					{
						topic,
						fields,
						eventId,
					},
				),
			);

		const { connection, confirmation } = this.publishing;
		if (!connection.isReady)
			throw new PublishRefusedError("disconnected", eventId);

		const id = await connection
			.xAddNoMkStream(topicStreamKey(topic), "*", fields)
			.catch((cause: unknown) => {
				throw publishFailureOf(cause, eventId);
			});

		if (id === null) throw new PublishRejectedError("lost", eventId);

		await confirmation.confirmed(eventId);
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
		return new RedisConsumer({
			sub,
			terms,
			deliver,
			reader: createReadingConnection({
				url: this.url,
				name: readingConnectionName(this.instance, sub),
				random: this.instance.random,
			}),
			control: this.control,
			transactions: this.transactions,
			instance: this.instance,
		});
	}

	private publishingConnections(options: RedisBrokerOptions): {
		readonly named: readonly NamedConnection[];
		readonly publishing: Publishing;
	} {
		if (!options.deduplication) {
			const plain = this.connectionFor(
				connectionName(this.instance, "publish"),
			);
			return {
				named: [plain],
				publishing: {
					deduplicated: false,
					connection: plain.connection,
					confirmation: confirmationOf(plain.connection, this.confirm),
				},
			};
		}

		const size =
			options.deduplicationConnections ?? DEFAULT_DEDUPLICATION_CONNECTIONS;
		const pooled = Array.from({ length: size }, (_, index) =>
			this.connectionFor(deduplicationConnectionName(this.instance, index + 1)),
		);
		const pool = new RedisDeduplicationPool(
			pooled.map(({ connection }) => connection),
		);
		return { named: pooled, publishing: { deduplicated: true, pool } };
	}

	private connectionFor(name: string): NamedConnection {
		const connection = createConnection({
			url: this.url,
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
