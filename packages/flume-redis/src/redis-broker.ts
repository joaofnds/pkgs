import {
	Broker,
	BrokerClosedError,
	BrokerFactory,
	Bytes,
	Clock,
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
	Subscription,
	SystemClock,
	Topic,
	TopologyStore,
	untilAborted,
} from "@joaofnds/flume";
import { ErrorReply } from "redis";
import { asBuffer } from "./as-buffer";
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
	createLink,
	createReadingLink,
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
import { RedisLink } from "./redis-link";
import { RedisMemoryGuard } from "./redis-memory-guard";
import { RedisParkingStore } from "./redis-parking-store";
import { RedisRetentionSweep } from "./redis-retention-sweep";
import { requireSupportedServer } from "./redis-server-version";
import { RedisTopologyStore } from "./redis-topology-store";
import { RedisTransactions } from "./redis-transactions";
import { NODE_SIZE_SETTINGS, requireBoundedNodeSize } from "./stream-node-size";
import { confirmationOf, WriteConfirmation } from "./write-confirmation";

export function redisBroker(options: RedisBrokerOptions): BrokerFactory {
	return (instance) => new RedisBroker(instance, options, new SystemClock());
}

type Publishing =
	| {
			readonly deduplicated: false;
			readonly link: RedisLink<RedisConnection>;
			readonly confirmation: WriteConfirmation;
	  }
	| {
			readonly deduplicated: true;
			readonly pool: RedisDeduplicationPool<RedisLink<RedisConnection>>;
	  };

export class RedisBroker implements Broker {
	private readonly control: RedisConnection;
	private readonly publishing: Publishing;
	private readonly transactions: RedisTransactions;
	readonly topology: TopologyStore;
	readonly parking: ParkingStore;
	readonly retention: RetentionSweep;
	private readonly links: readonly RedisLink<RedisConnection>[];
	private readonly probe: GuardedBrokerProbe;
	private readonly state: RedisConnectionState;
	private readonly memoryGuard: RedisMemoryGuard;
	private readonly url: string;
	private readonly confirm: RedisConfirmation;
	private connecting?: AbortController;

	constructor(
		readonly instance: FlumeInstance,
		options: RedisBrokerOptions,
		private readonly connectionClock: Clock,
	) {
		validateRedisBrokerOptions(options);
		this.url = options.url;
		this.confirm = confirmationSetting(options.confirm);

		const control = this.linkNamed(connectionName(instance, "control"));
		const publishing = this.publishingLinks(options);
		const transaction = this.linkNamed(connectionName(instance, "transaction"));

		this.links = [control, ...publishing.links, transaction];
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
		this.state = new RedisConnectionState(this.links, this.probe);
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
			this.state.follow();
		} finally {
			if (this.connecting === connecting) this.connecting = undefined;
		}
	}

	private async establish(signal: AbortSignal): Promise<void> {
		await Promise.all(this.links.map((link) => link.connect(signal)));

		requireSupportedServer(await this.control.info("server"));
		await this.requireTransactions();
		await this.requireBoundedNodeSize();
		await checkConfirmation(this.control, this.confirm, this.probe);
		await this.memoryGuard.start(signal);
	}

	/** The driver sends `MULTI`, the writes and `EXEC` together, so a server that denies these credentials `MULTI` alone would run each write on its own. */
	private async requireTransactions(): Promise<void> {
		await this.control.multi().exec();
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

		const outstanding = new Set(this.links);
		const closed = this.links.map(async (link) => {
			await link.close();
			outstanding.delete(link);
		});

		try {
			await untilAborted(Promise.all(closed), signal);
		} catch (cause) {
			if (!signal.aborted) throw cause;

			if (outstanding.size === 0) return;

			for (const link of outstanding) void link.end();
			throw new CloseIncompleteError({
				outstanding: Array.from(outstanding, ({ name }) => name),
				cause,
			});
		}
	}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		const fields = { [ENVELOPE_FIELD]: asBuffer(body) };

		this.memoryGuard.refuse(eventId);
		if (this.publishing.deduplicated)
			return this.publishing.pool.run((link) =>
				emitDeduplicated(
					link,
					confirmationOf(link.connection, this.confirm),
					this.instance.clock,
					{
						topic,
						fields,
						eventId,
					},
				),
			);

		const { link, confirmation } = this.publishing;
		if (!link.isOpen) throw new PublishRefusedError("disconnected", eventId);

		const id = await link.connection
			.xAddNoMkStream(topicStreamKey(topic), "*", fields)
			.catch((cause: unknown) => {
				throw publishFailureOf(cause, eventId);
			});

		if (id === null) throw new PublishRejectedError("lost", eventId);

		await confirmation.confirmed(eventId);
	}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const reading = createReadingLink({
			url: this.url,
			name: readingConnectionName(this.instance, sub),
			clock: this.connectionClock,
			random: this.instance.random,
		});

		this.state.reportDials(reading);
		await reading.connect(signal);

		return new RedisConsumer({
			sub,
			terms,
			deliver,
			reading,
			control: this.control,
			transactions: this.transactions,
			instance: this.instance,
		});
	}

	private publishingLinks(options: RedisBrokerOptions): {
		readonly links: readonly RedisLink<RedisConnection>[];
		readonly publishing: Publishing;
	} {
		if (!options.deduplication) {
			const plain = this.linkNamed(connectionName(this.instance, "publish"));
			return {
				links: [plain],
				publishing: {
					deduplicated: false,
					link: plain,
					confirmation: confirmationOf(plain.connection, this.confirm),
				},
			};
		}

		const size =
			options.deduplicationConnections ?? DEFAULT_DEDUPLICATION_CONNECTIONS;
		const pooled = Array.from({ length: size }, (_, index) =>
			this.linkNamed(deduplicationConnectionName(this.instance, index + 1)),
		);
		const pool = new RedisDeduplicationPool(pooled);

		return { links: pooled, publishing: { deduplicated: true, pool } };
	}

	private linkNamed(name: string): RedisLink<RedisConnection> {
		return createLink({
			url: this.url,
			name,
			clock: this.connectionClock,
			random: this.instance.random,
		});
	}
}
