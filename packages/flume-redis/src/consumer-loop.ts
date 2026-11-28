import { setTimeout as sleep } from "node:timers/promises";
import {
	Bytes,
	ConsumerFailureReason,
	ConsumerLifetime,
	DeliveredMessage,
	DeliveryAdmissionError,
	DeliveryBatch,
	DeliveryBinding,
	guardDeliveryExecution,
	SettlementUnconfirmedError,
	Topic,
} from "@joaofnds/flume";
import { Throughput } from "@joaofnds/throughput";
import { AckBatch } from "./ack-batch";
import { BrokerClosedError } from "./broker-closed-error";
import { BrokerProbe, RedisDeliveryIssue } from "./broker-probe";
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
import { redisDeliveryFields } from "./redis-delivery-fields";
import { RedisHandle } from "./redis-handle";
import { RedisReaderRecovery } from "./redis-reader-recovery";
import { RedisReclaimSchedule } from "./redis-reclaim-schedule";
import { RedisTopologyClient } from "./redis-registration";
import { RedisSocketRegistration } from "./redis-socket-registration";
import { RedisSockets } from "./redis-sockets";
import { idOf } from "./stream-message";

type StreamEntry = [Buffer, Buffer[]];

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
	private readonly allowReaderReplacement?: (cause: unknown) => boolean;
	private readonly throughput: Throughput;
	readonly lifetime = new ConsumerLifetime("starting");
	private readonly shutdown = new AbortController();
	private activated = false;
	private inFlight = 0;
	private quiesced?: PromiseWithResolvers<void>;
	private readClientAborted = false;
	private opening?: Promise<void>;
	private consecutiveReadFailures = 0;
	private reclaimCursor = "0";
	private pendingCursor?: string;
	private readonly schedule: RedisReclaimSchedule;
	private readonly binding: DeliveryBinding;
	private deliverySession?: AbortSignal;
	private ackBatch = new AckBatch();

	private readonly options: ResolvedOptions;
	private readonly connection: RedisConnection;
	private readonly brokerThroughput: Throughput;
	private readonly probe: BrokerProbe<unknown>;
	private readonly registry: ConsumerRegistry<ConsumerLoop>;
	readonly verifyMember: (reader: RedisTopologyClient) => Promise<unknown>;
	private registration: RedisSocketRegistration;

	constructor(props: {
		binding: DeliveryBinding;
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
		allowReaderReplacement?: (cause: unknown) => boolean;
		throughput: Throughput;
		brokerThroughput: Throughput;
		options: ResolvedOptions;
		connection: RedisConnection;
		probe: BrokerProbe<unknown>;
		registry: ConsumerRegistry<ConsumerLoop>;
		verifyMember: (reader: RedisTopologyClient) => Promise<unknown>;
		registration: RedisSocketRegistration;
	}) {
		this.binding = props.binding;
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
		this.allowReaderReplacement = props.allowReaderReplacement;
		this.throughput = props.throughput;
		this.brokerThroughput = props.brokerThroughput;
		this.options = props.options;
		this.schedule = new RedisReclaimSchedule(props.options.reclaim);
		this.connection = props.connection;
		this.probe = props.probe;
		this.registry = props.registry;
		this.verifyMember = props.verifyMember;
		this.registration = props.registration;
		this.binding.observeStall(() => this.refreshHealth());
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
			this.binding.stalled ||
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
			if (this.opening) {
				const opening = this.opening;
				await opening;
				if (this.shutdown.signal.aborted) return;
				if (this.opening === opening) this.opening = undefined;
				continue;
			}

			const batch = await this.binding.reserve(this.options.readCount);
			if (this.opening || this.shutdown.signal.aborted) {
				batch.release();
				continue;
			}
			const reclaim =
				this.pendingCursor === undefined && this.schedule.reclaimNext();
			try {
				await this.turn(batch, reclaim);
			} catch (error) {
				if (this.shutdown.signal.aborted) return;
				if (this.opening) this.recordStall(error);
				else if (reclaim && !isReadDeadlineError(error))
					this.probe.reclaimFailed(error);
				else await this.stallConsumer(error);
			}
		}
	}

	private async turn(batch: DeliveryBatch, reclaim: boolean): Promise<void> {
		const sockets = this.sockets;
		try {
			if (this.pendingCursor !== undefined) {
				await this.readOwnPending(batch, this.pendingCursor);
			} else if (reclaim) {
				await this.reclaimTurn(batch);
			} else {
				await this.readTurn(batch);
				this.consecutiveReadFailures = 0;
				this.refreshHealth();
			}
		} finally {
			// A deadline can outlive its SDK request. Keep the unfilled reservation
			// until the revoked reader can no longer deliver from any of its sockets.
			if (this.readClientAborted || this.shutdown.signal.aborted) {
				void sockets.close().then(
					() => batch.release(),
					(error) => this.fail("failed", error),
				);
			} else batch.release();
		}
	}

	// The deadline is armed around an awaited read-client command and cleared when
	// it settles, so it never spans handler dispatch: both turns await their command
	// before dispatch, and acks leave on the write client.
	private async withReadDeadline<T>(
		operation: string,
		work: (client: ReadClient) => Promise<T>,
	): Promise<{ reply: T; check: () => void; session: AbortSignal }> {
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
					// The registration signals identify this reader and both writers.
					// Deliveries on those same sockets share their cancellation boundary.
					if (!this.deliverySession || this.deliverySession.aborted)
						this.deliverySession = AbortSignal.any([
							registration.signal,
							this.connection.control.registration.signal,
							this.connection.publisher.registration.signal,
						]);
					const session = this.deliverySession;
					const reply = await work(client);
					check();
					return { reply, check, session };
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
			if (client !== this.readClient) throw error;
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
		if (this.readClientAborted || this.shutdown.signal.aborted) return;
		this.readClientAborted = true;
		this.lifetime.stall();
		this.sockets.revoke();
		if (!this.shouldReplaceReader(error)) {
			this.fail("exhausted", error);
			return;
		}
		this.opening = this.replaceReadClient(error).catch((cause) => {
			if (!this.shutdown.signal.aborted)
				this.fail(connectionFailure(cause), cause);
		});
	}

	private shouldReplaceReader(cause: unknown): boolean {
		if (!this.allowReaderReplacement) return true;
		try {
			const decision: unknown = this.allowReaderReplacement(cause);
			if (typeof decision === "boolean") return decision;
			void Promise.resolve(decision).catch(() => {});
			this.probe.policyFailed?.(
				new TypeError("reader recovery policy must return a boolean"),
			);
		} catch (error) {
			this.probe.policyFailed?.(error);
		}
		return false;
	}

	private async replaceReadClient(cause: unknown): Promise<void> {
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
				this.pendingCursor = "0-0";
			},
			{
				cause,
				onAttemptFailed: (cause) => this.recordStall(cause),
				openSockets: () => this.handle.sockets(),
				predecessor: Promise.resolve().then(() => this.retireReader()),
			},
		);
	}

	private async retireReader(): Promise<void> {
		const closed = this.sockets.close();
		if (this.inFlight === 0) return closed;
		// The managed episode bounds this wait. A revoked handler can still be
		// running application code after its physical reader has gone away.
		this.quiesced = Promise.withResolvers<void>();
		await Promise.all([closed, this.quiesced.promise]);
	}

	private async readTurn(batch: DeliveryBatch): Promise<void> {
		const { reply, check, session } = await this.withReadDeadline(
			"xReadGroup",
			async (client) => {
				const remaining = batch.remainingPullWaitMs();
				if (remaining === 0) return this.missedPullWindow();
				const block = this.schedule.blockMs(
					Math.min(this.options.readTimeout, remaining),
				);
				return client.sendCommand<[Buffer, StreamEntry[]][] | null>([
					"XREADGROUP",
					"GROUP",
					this.group,
					this.options.consumerName,
					"COUNT",
					String(batch.count),
					"BLOCK",
					String(block),
					"STREAMS",
					this.stream,
					">",
				]);
			},
		);
		for (const [, entries] of reply ?? [])
			for (const entry of entries) {
				this.brokerThroughput.hit();
				this.throughput.hit();
				this.dispatch(batch, entry, 1, check, session);
			}
	}

	private async readOwnPending(
		batch: DeliveryBatch,
		cursor: string,
	): Promise<void> {
		const { reply, check, session } = await this.withReadDeadline(
			"readOwnPending",
			async (client) => {
				if (batch.remainingPullWaitMs() === 0) return this.missedPullWindow();
				const streams = await client.sendCommand<
					[Buffer, [Buffer, Buffer[] | null][]][] | null
				>([
					"XREADGROUP",
					"GROUP",
					this.group,
					this.options.consumerName,
					"COUNT",
					String(batch.count),
					"STREAMS",
					this.stream,
					cursor,
				]);
				return streams?.[0]?.[1] ?? [];
			},
		);
		if (!reply) return;
		this.consecutiveReadFailures = 0;
		this.refreshHealth();
		const rows = reply;
		const last = rows.at(-1);
		if (!last) {
			this.pendingCursor = undefined;
			return;
		}
		const entries: StreamEntry[] = [];
		for (const [id, fields] of rows) {
			if (fields) entries.push([id, fields]);
			else this.report(idOf(id), "trimmed-pending");
		}
		await this.dispatchPending(batch, entries, check, session);
		this.pendingCursor = idOf(last[0]);
	}

	private async missedPullWindow(): Promise<null> {
		// Repeated scheduler delays can exhaust even a valid grant. Let timers,
		// native I/O and shutdown run before this reader requests a new one.
		await sleep(1, undefined, { signal: this.shutdown.signal });
		return null;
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

	private async reclaimTurn(batch: DeliveryBatch): Promise<void> {
		const { reply, check, session } = await this.withReadDeadline(
			"xAutoClaim",
			async (client) => {
				if (batch.remainingPullWaitMs() === 0) return this.missedPullWindow();
				return client.sendCommand<[Buffer, StreamEntry[], Buffer[]]>([
					"XAUTOCLAIM",
					this.stream,
					this.group,
					this.options.consumerName,
					String(this.options.reclaim.minIdleTime),
					this.reclaimCursor,
					"COUNT",
					String(batch.count),
				]);
			},
		);
		if (!reply) return;
		const [next, pending, deleted] = reply;
		const nextCursor = idOf(next);
		this.reclaimCursor = nextCursor === "0-0" ? "0" : nextCursor;
		for (const deletedId of deleted ?? [])
			this.report(idOf(deletedId), "trimmed-pending");
		const delivered = await this.dispatchPending(
			batch,
			pending,
			check,
			session,
		);
		if (delivered) this.probe.reclaimed(delivered);
	}

	private async dispatchPending(
		batch: DeliveryBatch,
		pending: StreamEntry[],
		check: () => void,
		session: AbortSignal,
	): Promise<number> {
		if (!pending.length) return 0;
		const { reply: counts } = await this.withReadDeadline(
			"xPendingRange",
			(client) => {
				check();
				return Promise.all(
					pending.map(([id]) => this.deliveryCount(client, idOf(id))),
				);
			},
		);
		let delivered = 0;
		for (const [index, entry] of pending.entries()) {
			const count = counts[index];
			if (count === undefined) continue;
			this.dispatch(batch, entry, count, check, session);
			delivered++;
		}
		return delivered;
	}

	throughputPerSecond(): number {
		return this.throughput.perSecond();
	}

	async stop(): Promise<void> {
		this.lifetime.drain();
		this.binding.close();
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

	private async deliveryCount(
		client: ReadClient,
		id: string,
	): Promise<number | undefined> {
		const pending = await client.xPendingRange(
			this.stream,
			this.group,
			id,
			id,
			1,
		);
		const entry = pending[0];
		if (!entry || idOf(entry.id) !== id) this.report(id, "missing-pending");
		else if (String(entry.consumer) !== this.options.consumerName)
			this.report(id, "changed-owner");
		else if (
			Number.isSafeInteger(entry.deliveriesCounter) &&
			entry.deliveriesCounter >= 2
		)
			return entry.deliveriesCounter;
		else this.report(id, "invalid-count");
		return undefined;
	}

	private report(
		id: string,
		reason: RedisDeliveryIssue["reason"],
		admission?: DeliveryAdmissionError["reason"],
	): void {
		this.probe.deliveryIssue?.({
			stream: this.stream,
			group: this.group,
			id,
			reason,
			...(admission === undefined ? {} : { admission }),
		});
	}

	private dispatch(
		batch: DeliveryBatch,
		[nativeId, fields]: StreamEntry,
		deliveryCount: number,
		check: () => void,
		session: AbortSignal,
	): void {
		const id = idOf(nativeId);
		const raw = redisDeliveryFields(fields);
		if (!raw) {
			this.report(id, "oversized");
			return;
		}
		let entered = false;
		void batch
			.run(async (admitted) => {
				check();
				const execution = guardDeliveryExecution(admitted, check);
				execution.assertCanInvoke();
				const settle = () => execution.assertCanSettle();
				const message = new RedisDeliveredMessage({
					topic: this.topic,
					id,
					body: raw.body,
					deliveryCount,
					ack: () => this.scheduleAck(id, settle),
					park: (topic, frame) => this.park(topic, frame, settle),
					instanceId: this.instanceId,
					execution,
					generation: this.options.generation,
					invalidFrame: raw.invalidFrame,
				});
				this.inFlight++;
				try {
					entered = true;
					await this.handler(message);
				} finally {
					this.inFlight--;
					if (this.inFlight === 0 && this.quiesced) {
						this.quiesced.resolve();
						this.quiesced = undefined;
					}
				}
			}, session)
			.catch((cause) => {
				if (entered) this.report(id, "dispatch-failed");
				else
					this.report(
						id,
						"admission-refused",
						cause instanceof DeliveryAdmissionError ? cause.reason : undefined,
					);
			});
	}

	// Handlers can await their own acknowledgement. Flush in a microtask, then
	// swap the batch before sending so another acknowledgement cannot join it.
	private scheduleAck(id: string, check: () => void): Promise<void> {
		try {
			check();
		} catch (cause) {
			return Promise.reject(new SettlementUnconfirmedError(cause));
		}
		const batch = this.ackBatch;
		if (batch.size >= 16)
			return Promise.reject(
				new SettlementUnconfirmedError(
					new Error("Redis acknowledgement batch is full"),
				),
			);

		if (batch.size === 0) {
			const deadline = performance.now() + this.options.settlement.timeoutMs;
			queueMicrotask(() => this.flushAcks(deadline));
		}
		return batch.add(id, check);
	}

	private async flushAcks(deadline: number): Promise<void> {
		const batch = this.ackBatch;
		this.ackBatch = new AckBatch();
		try {
			await batch.submit((ids) =>
				this.connection.control.execute(deadline, (writer) =>
					writer.xAck(this.stream, this.group, ids),
				),
			);
		} catch (error) {
			const reason = commandFailure(error);
			if (reason) this.fail(reason, error);
		}
	}
}
