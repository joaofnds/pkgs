import {
	BrokerClosedError,
	BrokerFactory,
	Bytes,
	Clock,
	CloseIncompleteError,
	ConsoleProbeLogger,
	EventId,
	MemoryUse,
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
	Publisher,
	RetentionSweep,
	Subscription,
	TopologyStore,
	untilAborted,
} from "@joaofnds/flume/adapter";
import { ErrorReply } from "redis";

import { checkConfirmation } from "./confirmation-start-check";
import { DeduplicatedPublisher } from "./deduplicated-publisher";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import { PlainPublisher } from "./plain-publisher";
import {
	confirmationSetting,
	DEFAULT_DEDUPLICATION_CONNECTIONS,
	ObservedRedisBrokerOptions,
	RedisBrokerOptions,
	RedisConfirmation,
	validateRedisBrokerOptions,
} from "./redis-broker-options";
import {
	createLink,
	createReadingLink,
	RedisConnection,
	RedisReadingConnection,
} from "./redis-connection";
import {
	connectionName,
	deduplicationConnectionName,
	readingConnectionName,
} from "./redis-connection-names";
import { RedisConnectionState } from "./redis-connection-state";
import { RedisConsumer } from "./redis-consumer";
import { RedisLink } from "./redis-link";
import { RedisMemoryGuard } from "./redis-memory-guard";
import { RedisParkingStore } from "./redis-parking-store";
import { RedisRetentionSweep } from "./redis-retention-sweep";
import { requireSupportedServer } from "./redis-server-version";
import { RedisTopologyStore } from "./redis-topology-store";
import { RedisTransactions } from "./redis-transactions";
import { isErrorCode } from "./reply-codes";
import { NODE_SIZE_SETTINGS, requireBoundedNodeSize } from "./stream-node-size";
import { confirmationOf } from "./write-confirmation";

export function redisBroker(options: RedisBrokerOptions): BrokerFactory {
	const clock = new SystemClock();
	const probe =
		options.probe === undefined
			? new LoggingBrokerProbe(new ConsoleProbeLogger(console, clock))
			: options.probe;

	return (instance) => new RedisBroker(instance, { ...options, probe }, clock);
}

export class RedisBroker implements Broker {
	private readonly control: RedisConnection;
	private readonly publisher: Publisher;
	private readonly transactions: RedisTransactions;
	readonly topology: TopologyStore;
	readonly parking: ParkingStore;
	readonly retention: RetentionSweep;
	private readonly links: readonly RedisLink<RedisConnection>[];
	private readonly readings = new Set<RedisLink<RedisReadingConnection>>();
	private readonly probe: GuardedBrokerProbe;
	private readonly state: RedisConnectionState;
	private readonly memoryGuard: RedisMemoryGuard;
	private readonly url: string;
	private readonly confirm: RedisConfirmation;
	private connecting = new AbortController();

	constructor(
		readonly instance: FlumeInstance,
		options: ObservedRedisBrokerOptions,
		/** Never the instance's clock. One advance of a fake clock fires a ping and the limit on its answer together, which ends a healthy connection. */
		private readonly connectionClock: Clock,
	) {
		validateRedisBrokerOptions(options);

		this.url = options.url;
		this.confirm = confirmationSetting(options.confirm);

		const control = this.linkNamed(connectionName(instance, "control"));
		const publishing = this.publishing(options);
		const transaction = this.linkNamed(connectionName(instance, "transaction"));

		this.links = [control, ...publishing.links, transaction];
		this.control = control.connection;
		this.publisher = publishing.publisher;
		this.transactions = new RedisTransactions(transaction.connection, instance);
		this.topology = new RedisTopologyStore(
			this.control,
			this.transactions,
			instance.id,
		);
		this.parking = new RedisParkingStore(this.control, this.transactions);
		this.retention = new RedisRetentionSweep(
			this.control,
			this.transactions,
			instance,
		);
		this.probe = new GuardedBrokerProbe(options.probe);
		this.state = new RedisConnectionState(this.links, this.probe);
		this.memoryGuard = new RedisMemoryGuard(
			async () =>
				String(
					await this.control.sendCommand(["INFO", "memory", "persistence"]),
				),
			instance.clock,
			this.probe,
		);
	}

	get connected(): boolean {
		return this.state.connected;
	}

	get dialFailure(): unknown {
		return [...this.links, ...this.readings].find(
			({ dialFailure }) => dialFailure !== undefined,
		)?.dialFailure;
	}

	get memory(): MemoryUse | undefined {
		return this.memoryGuard.memory;
	}

	async connect(signal: AbortSignal): Promise<void> {
		this.connecting = new AbortController();

		const establishing = AbortSignal.any([signal, this.connecting.signal]);

		await untilAborted(this.establish(establishing), establishing);

		this.state.follow();
	}

	private async establish(signal: AbortSignal): Promise<void> {
		await Promise.all(this.links.map((link) => link.connect(signal)));

		requireSupportedServer(await this.control.info("server"));

		await this.requireTransactions();
		await this.checkNodeSize();
		await checkConfirmation(this.control, this.confirm, this.probe);
		await this.memoryGuard.start(signal);
	}

	/** Without it, a server that denies these credentials `MULTI` alone would run each write of a transaction on its own. */
	private async requireTransactions(): Promise<void> {
		await this.control.multi().exec();
	}

	private async checkNodeSize(): Promise<void> {
		try {
			requireBoundedNodeSize(
				await this.control.configGet(Array.from(NODE_SIZE_SETTINGS)),
			);
		} catch (cause) {
			if (!(cause instanceof ErrorReply)) throw cause;

			this.probe.nodeSizeUnknown(cause);
		}
	}

	async close(signal: AbortSignal): Promise<void> {
		this.connecting.abort(new BrokerClosedError());
		this.state.unfollow();
		this.memoryGuard.stop();

		const outstanding = new Set<RedisLink>([...this.links, ...this.readings]);
		const closed = [
			...this.links.map((link) => ({ link, done: link.close() })),
			...Array.from(this.readings, (link) => ({
				link,
				done: this.endReading(link),
			})),
		].map(({ link, done }) => done.then(() => outstanding.delete(link)));

		try {
			await untilAborted(Promise.all(closed), signal);
		} catch (cause) {
			if (outstanding.size === 0) return;

			for (const link of outstanding) void link.end();

			throw new CloseIncompleteError({
				outstanding: Array.from(outstanding, ({ name }) => name),
				cause,
			});
		}
	}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		this.memoryGuard.requireAdmission({ topic, eventId });
		await this.publisher.publish(topic, body, eventId);
	}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const reading = createReadingLink({
			url: this.url,
			name: readingConnectionName(this.instance, sub),
			clock: this.connectionClock,
			random: this.instance.random,
		});

		this.readings.add(reading);
		this.state.reportDials(reading);

		try {
			await reading.connect(signal);
		} catch (cause) {
			if (signal.aborted) throw cause;

			this.readings.delete(reading);

			if (isErrorCode(cause, "NOPERM")) {
				throw new TopologyReadRefusedError("permission", cause);
			}

			throw cause;
		}

		const consumer = new RedisConsumer({
			sub,
			terms,
			deliver,
			reading,
			control: this.control,
			transactions: this.transactions,
			instance: this.instance,
		});

		void consumer.lifetime.ended.then(() => this.endReading(reading));

		return consumer;
	}

	private async endReading(
		reading: RedisLink<RedisReadingConnection>,
	): Promise<void> {
		await reading.end();
		this.readings.delete(reading);
	}

	private publishing(options: RedisBrokerOptions): {
		readonly links: readonly RedisLink<RedisConnection>[];
		readonly publisher: Publisher;
	} {
		const { confirm, instance } = this;

		if (!options.deduplication) {
			const link = this.linkNamed(connectionName(instance, "publish"));
			return {
				links: [link],
				publisher: new PlainPublisher(
					link,
					confirmationOf(link.connection, confirm),
				),
			};
		}

		const length =
			options.deduplication === true
				? DEFAULT_DEDUPLICATION_CONNECTIONS
				: options.deduplication.connections;
		const links = Array.from({ length }, (_, index) =>
			this.linkNamed(deduplicationConnectionName(instance, index + 1)),
		);

		return {
			links,
			publisher: new DeduplicatedPublisher({
				links,
				confirm,
				instance,
			}),
		};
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
