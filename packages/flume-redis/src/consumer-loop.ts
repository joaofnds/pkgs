import { setTimeout as sleep } from "node:timers/promises";
import {
	Bytes,
	ConsumerFailureReason,
	ConsumerLifetime,
	DeliveredMessage,
	SettlementUnconfirmedError,
	Topic,
} from "@joaofnds/flume";
import { Throughput } from "@joaofnds/throughput";
import { AckBatch } from "./ack-batch";
import { BrokerClosedError } from "./broker-closed-error";
import { BrokerProbe } from "./broker-probe";
import { ReadClient, watchTermination } from "./clients";
import { ConsumerHandle, ConsumerRegistry } from "./consumer-registry";
import { RedisDeliveredMessage } from "./delivered-message";
import {
	commandFailure,
	connectionFailure,
	isClientClosedError,
	isReadDeadlineError,
} from "./errors";
import { ResolvedOptions } from "./options";
import { ReadDeadlineError } from "./read-deadline-error";
import { RedisCommandRefused } from "./redis-command-refused";
import { RedisConnection } from "./redis-connection";
import { RedisHandle } from "./redis-handle";
import { RedisReaderRecovery } from "./redis-reader-recovery";
import { RedisTopologyClient } from "./redis-registration";
import { RedisSocketRegistration } from "./redis-socket-registration";
import { RedisSockets } from "./redis-sockets";
import { bodyOf, idOf } from "./stream-message";

const READ_BACKOFF_STEP = 50;
const READ_BACKOFF_JITTER = 200;

export class ConsumerLoop implements ConsumerHandle {
	private readonly topic: Topic;
	readonly stream: string;
	readonly group: string;
	private readonly instanceId?: string;
	private readonly park: (
		topic: Topic,
		frame: Bytes,
		check: () => void,
	) => Promise<void>;
	private readonly handler: (msg: DeliveredMessage) => Promise<void>;
	private readClient: ReadClient;
	private sockets: RedisSockets;
	private readonly handle: RedisHandle;
	private readonly recovery: RedisReaderRecovery;
	private readonly throughput: Throughput;
	readonly lifetime = new ConsumerLifetime("starting");
	private readonly shutdown = new AbortController();
	private activated = false;
	private inFlight = 0;
	private readClientAborted = false;
	private readFault?: unknown;
	private opening?: Promise<void>;
	private consecutiveReadFailures = 0;
	private reclaimCursor = "0";
	private lastReclaimAt = 0;
	private ackBatch = new AckBatch();

	private readonly options: ResolvedOptions;
	private readonly connection: RedisConnection;
	private readonly brokerThroughput: Throughput;
	private readonly probe: BrokerProbe<unknown>;
	private readonly registry: ConsumerRegistry<ConsumerLoop>;
	readonly verifyMember: (reader: RedisTopologyClient) => Promise<unknown>;
	private registration: RedisSocketRegistration;

	constructor(props: {
		topic: Topic;
		stream: string;
		group: string;
		instanceId?: string;
		park: (topic: Topic, frame: Bytes, check: () => void) => Promise<void>;
		handler: (msg: DeliveredMessage) => Promise<void>;
		readClient: ReadClient;
		sockets: RedisSockets;
		handle: RedisHandle;
		recovery: RedisReaderRecovery;
		throughput: Throughput;
		brokerThroughput: Throughput;
		options: ResolvedOptions;
		connection: RedisConnection;
		probe: BrokerProbe<unknown>;
		registry: ConsumerRegistry<ConsumerLoop>;
		verifyMember: (reader: RedisTopologyClient) => Promise<unknown>;
		registration: RedisSocketRegistration;
	}) {
		this.topic = props.topic;
		this.stream = props.stream;
		this.group = props.group;
		this.instanceId = props.instanceId;
		this.park = props.park;
		this.handler = props.handler;
		this.readClient = props.readClient;
		this.sockets = props.sockets;
		this.handle = props.handle;
		this.recovery = props.recovery;
		this.throughput = props.throughput;
		this.brokerThroughput = props.brokerThroughput;
		this.options = props.options;
		this.connection = props.connection;
		this.probe = props.probe;
		this.registry = props.registry;
		this.verifyMember = props.verifyMember;
		this.registration = props.registration;
		this.watchReader(this.readClient);
	}

	async activate(): Promise<void> {
		this.shutdown.signal.throwIfAborted();
		if (this.activated) return;

		this.activated = true;
		this.throughput.start();
		this.lifetime.resume();
		this.refreshHealth();
		void this.readLoop().catch((error) => this.fail("failed", error));
	}

	private watchReader(client: ReadClient): void {
		const sockets = this.sockets;
		client.on("reconnecting", () => {
			if (client !== this.readClient) return;
			this.refreshHealth();
		});
		client.on("ready", () => this.refreshHealth());
		watchTermination(
			client,
			(reason, error) => {
				if (this.readClient !== client || this.shutdown.signal.aborted) return;

				if (
					reason === "exhausted" &&
					this.activated &&
					this.inFlight === 0 &&
					this.connection.control.client.isReady
				) {
					this.abortReadClient(error);
				} else this.fail(reason, error);
			},
			() => sockets.revoke(),
		);
	}

	refreshHealth(): void {
		if (!this.activated) return;

		if (
			!this.registration.current() ||
			!this.connection.control.registration.current() ||
			!this.connection.publisher.registration.current() ||
			this.consecutiveReadFailures > 0
		) {
			this.lifetime.stall();
		} else {
			this.lifetime.resume();
		}
	}

	async checkHeldGroup(): Promise<void> {
		if (
			this.inFlight === 0 ||
			this.shutdown.signal.aborted ||
			!this.connection.control.registration.current()
		)
			return;

		try {
			await this.connection.control.run((writer) =>
				writer.xPendingRange(this.stream, this.group, "-", "+", 1),
			);
		} catch (error) {
			if (this.shutdown.signal.aborted) return;

			const reason = commandFailure(error);
			if (reason) {
				this.fail(reason, error);
				return;
			}

			this.probe.healthCheckFailed(error);
		}
	}

	private async readLoop(): Promise<void> {
		while (!this.shutdown.signal.aborted) {
			if (this.readClientAborted) {
				try {
					this.opening = this.replaceReadClient();
					await this.opening;
				} catch (error) {
					if (this.shutdown.signal.aborted) return;

					this.fail(connectionFailure(error), error);
					return;
				} finally {
					this.opening = undefined;
				}
			}

			try {
				await this.reclaimTurn();
			} catch (error) {
				if (this.shutdown.signal.aborted) return;

				if (isReadDeadlineError(error)) {
					await this.stallConsumer(error);
					continue;
				}
				this.probe.reclaimFailed(error);
				if (this.readClientAborted) continue;
			}

			try {
				await this.readTurn();
				this.consecutiveReadFailures = 0;
				this.refreshHealth();
			} catch (error) {
				if (this.shutdown.signal.aborted) return;

				await this.stallConsumer(error);
			}
		}
	}

	// The deadline is armed around an awaited read-client command and cleared when
	// it settles, so it never spans handler dispatch: both turns await their command
	// before Promise.all(deliver), and acks leave on the write client.
	private async withReadDeadline<T>(
		operation: string,
		work: (client: ReadClient) => Promise<T>,
	): Promise<{ reply: T; check: () => void }> {
		const deadline = this.options.readDeadline;
		const client = this.readClient;
		let timer: NodeJS.Timeout | undefined;

		try {
			// Promise.race, not a bare void: an abandoned promise with no handler
			// becomes an unhandled rejection when its client is destroyed.
			return await Promise.race([
				(async () => {
					const registration = this.registration;
					if (!registration.current())
						await registration.verify(this.shutdown.signal);
					const reader = registration.current();
					const checkWriters = this.connection.pinWriters();
					const check = () => {
						this.shutdown.signal.throwIfAborted();
						checkWriters();
						if (!reader || reader !== this.registration.current())
							throw new RedisCommandRefused(
								"Redis delivery reader changed or is unverified",
							);
					};
					check();
					const reply = await work(client);
					check();
					return { reply, check };
				})(),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() => reject(new ReadDeadlineError(operation, deadline)),
						deadline,
					);
				}),
			]);
		} catch (error) {
			// destroy() after the race settles: destroying first would reject the
			// in-flight command with DisconnectsClientError and win the race with it.
			const reason = commandFailure(error);
			if (reason) this.fail(reason, error);
			else if (isClientClosedError(error) && !this.readClientAborted)
				this.fail("exhausted", error);
			else if (isReadDeadlineError(error)) this.abortReadClient(error);
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	private abortReadClient(error: unknown): void {
		this.readFault = error;
		this.readClientAborted = true;
		this.lifetime.stall();
		this.sockets.revoke();
	}

	private async replaceReadClient(): Promise<void> {
		await this.recovery.recover(
			this.stream,
			this.group,
			this.shutdown.signal,
			(reader, sockets) => {
				this.readClient = reader;
				this.registration = new RedisSocketRegistration(
					reader,
					sockets,
					this.verifyMember,
				);
				this.sockets = sockets;
				this.watchReader(reader);
				this.readClientAborted = false;
				this.readFault = undefined;
			},
			{
				cause: this.readFault,
				onAttemptFailed: (cause) => this.recordStall(cause),
				openSockets: () => this.handle.sockets(),
				predecessor: this.sockets.close(),
			},
		);
	}

	private async readTurn(): Promise<void> {
		const { reply: response, check } = await this.withReadDeadline(
			"xReadGroup",
			(client) =>
				client.xReadGroup(
					this.group,
					this.options.consumerName,
					[{ key: this.stream, id: ">" }],
					{ BLOCK: this.options.readTimeout, COUNT: this.options.readCount },
				),
		);
		if (!response) return;

		for (const stream of response) {
			// Concurrent dispatch so the batch's acks coalesce into one multi-id XACK
			// (scheduleAck); a sequential `await` per message un-coalesces them and regresses throughput.
			await Promise.all(
				stream.messages.map((raw) => {
					this.brokerThroughput.hit();
					this.throughput.hit();
					return this.deliver(idOf(raw.id), bodyOf(raw.message), 1, check);
				}),
			);
		}
	}

	private recordStall(error: unknown): void {
		this.consecutiveReadFailures += 1;
		this.lifetime.stall();

		if (this.consecutiveReadFailures > 1) {
			this.probe.consumerStalled({
				stream: this.stream,
				group: this.group,
				consecutive: this.consecutiveReadFailures,
				error,
			});
		}
	}

	private async stallConsumer(error: unknown): Promise<void> {
		this.recordStall(error);
		await sleep(this.readBackoff(this.consecutiveReadFailures), undefined, {
			signal: this.shutdown.signal,
		});
	}

	private fail(reason: ConsumerFailureReason, error: unknown): void {
		if (this.shutdown.signal.aborted) return;

		this.lifetime.fail(reason, error);
		this.ended(error);
	}

	ended(error: unknown): void {
		this.registry.stop(this);
		this.probe.consumerStopped({
			stream: this.stream,
			group: this.group,
			error,
		});
	}

	private async reclaimTurn(): Promise<void> {
		const now = Date.now();
		if (now - this.lastReclaimAt < this.options.reclaim.interval) return;
		if (!this.shouldReclaim()) return;

		this.lastReclaimAt = now;
		const { reply: claim, check } = await this.withReadDeadline(
			"xAutoClaim",
			(client) =>
				client.xAutoClaim(
					this.stream,
					this.group,
					this.options.consumerName,
					this.options.reclaim.minIdleTime,
					this.reclaimCursor,
					{ COUNT: this.options.readCount },
				),
		);
		// idOf() normalizes the Buffer cursor so the "0-0" terminator compares (raw compare would loop forever).
		const nextCursor = idOf(claim.nextId);
		this.reclaimCursor = nextCursor === "0-0" ? "0" : nextCursor;

		const pending = claim.messages.filter((raw) => raw !== null);
		if (pending.length === 0) return;

		const { reply: claimed } = await this.withReadDeadline(
			"xPendingRange",
			(client) => {
				check();
				return Promise.all(
					pending.map(async (raw) => {
						const id = idOf(raw.id);
						return {
							id,
							body: bodyOf(raw.message),
							count: await this.deliveryCount(client, id),
						};
					}),
				);
			},
		);
		await Promise.all(
			claimed.map((msg) => this.deliver(msg.id, msg.body, msg.count, check)),
		);

		this.probe.reclaimed(claimed.length);
	}

	throughputPerSecond(): number {
		return this.throughput.perSecond();
	}

	async stop(): Promise<void> {
		this.lifetime.drain();
		this.shutdown.abort(new BrokerClosedError());
		const operations = [
			this.handle.stop(),
			this.sockets.close(),
			Promise.resolve().then(() => this.throughput.stop()),
			this.opening?.catch(() => {}),
		];
		try {
			const results = await Promise.allSettled(operations);
			const failures = results.flatMap((result) =>
				result.status === "rejected" ? [result.reason] : [],
			);
			if (failures.length > 0) {
				throw new AggregateError(
					failures,
					"Redis subscription shutdown failed",
				);
			}
		} finally {
			this.lifetime.stop();
		}
	}

	private readBackoff(consecutive: number): number {
		const delay = Math.min(
			2 ** consecutive * READ_BACKOFF_STEP,
			this.options.readTimeout,
		);

		return delay + Math.floor(Math.random() * READ_BACKOFF_JITTER);
	}

	private async deliveryCount(client: ReadClient, id: string): Promise<number> {
		const pending = await client.xPendingRange(
			this.stream,
			this.group,
			id,
			id,
			1,
		);
		return pending.length > 0 ? pending[0].deliveriesCounter : 1;
	}

	private async deliver(
		id: string,
		body: Bytes,
		deliveryCount: number,
		check: () => void,
	): Promise<void> {
		if (this.shutdown.signal.aborted) return;

		check();
		const message = new RedisDeliveredMessage(
			this.topic,
			id,
			body,
			deliveryCount,
			() => this.scheduleAck(id, check),
			(topic, frame) => this.park(topic, frame, check),
			this.instanceId,
		);
		this.inFlight += 1;
		try {
			await this.handler(message);
		} finally {
			this.inFlight -= 1;
		}
	}

	// Two foot-guns in this ack-coalescing pair: (1) the flush is a microtask, not a
	// Promise.all-completion callback — handlers await their own ack inside the read
	// loop's Promise.all, so flushing after it deadlocks; the microtask fires while they
	// are parked. (2) flushAcks swaps in a fresh batch BEFORE awaiting, so acks landing
	// mid-XACK coalesce into the next batch, not a list already in flight.
	private scheduleAck(id: string, check: () => void): Promise<void> {
		try {
			check();
		} catch (cause) {
			return Promise.reject(new SettlementUnconfirmedError(cause));
		}
		const batch = this.ackBatch;
		if (batch.ids.length >= this.options.readCount)
			return Promise.reject(
				new SettlementUnconfirmedError(
					new Error("Redis acknowledgement batch is full"),
				),
			);

		if (batch.isEmpty()) {
			const deadline = performance.now() + this.options.settlement.timeoutMs;
			queueMicrotask(() => this.flushAcks(deadline, check));
		}
		return batch.add(id);
	}

	private async flushAcks(deadline: number, check: () => void): Promise<void> {
		const batch = this.ackBatch;
		this.ackBatch = new AckBatch();
		try {
			check();
			const count = await this.connection.control.execute(deadline, (writer) =>
				writer.xAck(this.stream, this.group, batch.ids),
			);
			if (count === batch.ids.length) batch.resolve();
			else
				batch.reject(
					new SettlementUnconfirmedError(
						new Error(
							`Redis acknowledged ${count} of ${batch.ids.length} entries`,
						),
					),
				);
		} catch (error) {
			const reason = commandFailure(error);
			if (reason) this.fail(reason, error);
			batch.reject(new SettlementUnconfirmedError(error));
		}
	}

	private shouldReclaim(): boolean {
		return (
			this.throughput.perSecond() < this.options.reclaim.throughputThreshold
		);
	}
}
