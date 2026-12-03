import {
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
import { WatchError } from "redis";
import { AckBatch } from "./ack-batch";
import { BrokerClosedError } from "./broker-closed-error";
import { BrokerProbe, RedisDeliveryIssue } from "./broker-probe";
import { claimParkingSource } from "./claim-parking-source";
import { ReadClient, watchTermination } from "./clients";
import { ConsumerHandle, ConsumerRegistry } from "./consumer-registry";
import { RedisDeliveredMessage } from "./delivered-message";
import { DeliveryGapDetector } from "./delivery-gap-detector";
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
import { readGroupPosition } from "./redis-group-position";
import { RedisHandle } from "./redis-handle";
import type { RedisParkingDisposition } from "./redis-parking-disposition";
import {
	type ParkingDirectory,
	parkingAttemptKey,
	parkingFenceKey,
	parkingRecordKey,
	parkingStripeKey,
} from "./redis-parking-keys";
import {
	expired,
	getIncident,
	getParkingRow,
	type ParkingSource,
	parkingRecordMissing,
	parkingSlots,
	reconcileParkingReceipt,
	redisNow,
	retirementCommands,
} from "./redis-parking-native";
import { retainedParkingSource } from "./redis-parking-original";
import { RedisParkingRowError } from "./redis-parking-row-error";
import { RedisReadRoute, RedisReadRoutes } from "./redis-read-routes";
import { RedisReaderRecovery } from "./redis-reader-recovery";
import { RedisReclaimSchedule } from "./redis-reclaim-schedule";
import { drift, missing, RedisTopologyClient } from "./redis-registration";
import { RedisSocketRegistration } from "./redis-socket-registration";
import { RedisSockets } from "./redis-sockets";
import { idOf } from "./stream-message";
import { Timer } from "./timer";

type StreamEntry = [Buffer, Buffer[]];

const READ_BACKOFF_STEP = 50;
const READ_BACKOFF_JITTER = 200;
const PENDING_AUDIT_PAGE = 100;

export class ConsumerLoop implements ConsumerHandle {
	private readonly topic: Topic;
	readonly stream: string;
	readonly group: string;
	private readonly instanceId?: string;
	private readonly gaps?: DeliveryGapDetector;
	private audits: Promise<void> = Promise.resolve();
	private readonly disposition: (
		source: ParkingSource,
		execution: NonNullable<DeliveredMessage["execution"]>,
		observeCapacity: (full: boolean) => void,
	) => RedisParkingDisposition;
	private parkingFull = false;
	private parkingAuditAt = 0;
	private parkingWakeAt = 0;
	private recoverThrough?: number;
	private readonly authority: {
		key: string;
		sink: string;
		revision: string;
		limit: number;
	};
	private readonly inspectParkingCapacity: () => Promise<boolean>;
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
	private readonly routes: RedisReadRoutes;
	private readonly schedule: RedisReclaimSchedule;
	private readonly binding: DeliveryBinding;
	private deliverySession?: AbortSignal;

	private readonly options: ResolvedOptions;
	private readonly connection: RedisConnection;
	private readonly brokerThroughput: Throughput;
	private readonly probe: BrokerProbe<unknown>;
	private readonly registry: ConsumerRegistry<ConsumerLoop>;
	readonly verifyMember: (reader: RedisTopologyClient) => Promise<unknown>;
	private registration: RedisSocketRegistration;
	private readonly timer: Timer;

	constructor(props: {
		binding: DeliveryBinding;
		topic: Topic;
		stream: string;
		replayStream: string;
		group: string;
		instanceId?: string;
		gaps?: DeliveryGapDetector;
		disposition: ConsumerLoop["disposition"];
		authority: ConsumerLoop["authority"];
		inspectParkingCapacity: () => Promise<boolean>;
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
		timer: Timer;
	}) {
		this.binding = props.binding;
		this.topic = props.topic;
		this.stream = props.stream;
		this.routes = new RedisReadRoutes(props.stream, props.replayStream);
		this.group = props.group;
		this.instanceId = props.instanceId;
		this.gaps = props.gaps;
		this.disposition = props.disposition;
		this.authority = props.authority;
		this.inspectParkingCapacity = props.inspectParkingCapacity;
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
		this.timer = props.timer;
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
			this.parkingFull ||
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
			(!this.parkingFull && this.inFlight === 0) ||
			this.shutdown.signal.aborted ||
			!this.connection.control.registration.current()
		)
			return;

		try {
			if (this.parkingFull) {
				this.parkingFull = await this.inspectParkingCapacity();
				this.refreshHealth();
			}
			if (!this.inFlight) return;
			await this.connection.control.run((writer) =>
				Promise.all(
					[this.routes.live, this.routes.replay].map((route) =>
						writer.xPendingRange(route.stream, this.group, "-", "+", 1),
					),
				),
			);
		} catch (error) {
			this.checkFailed(error);
		}
	}

	async auditDelivery(): Promise<void> {
		if (
			this.shutdown.signal.aborted ||
			!this.connection.control.registration.current()
		)
			return;

		try {
			await this.auditGaps();
		} catch (error) {
			this.checkFailed(error);
		}
	}

	private checkFailed(error: unknown): void {
		if (this.shutdown.signal.aborted) return;

		const reason = commandFailure(error);
		if (reason) this.fail(reason, error);
		else this.probe.healthCheckFailed(error);
	}

	private auditGaps(): Promise<void> {
		const audit = this.audits.then(() => this.audit());
		this.audits = audit.catch(() => {});
		return audit;
	}

	private async audit(): Promise<void> {
		const gaps = this.gaps;
		if (gaps === undefined) return;

		const position = await this.connection.control.run((writer) =>
			readGroupPosition(writer, this.stream, this.group),
		);
		if (position === undefined) return;

		const audit = gaps.audit(position);
		const found =
			audit.kind === "settled"
				? audit.gaps
				: gaps.settle(await this.pendingIds(audit.after, audit.through));
		for (const gap of found)
			this.probe.deliveryGap?.({
				stream: this.stream,
				group: this.group,
				...gap,
			});
	}

	private async pendingIds(after: string, through: string): Promise<string[]> {
		const ids: string[] = [];
		for (;;) {
			const rows = await this.connection.control.run((writer) =>
				writer.xPendingRange(
					this.stream,
					this.group,
					`(${ids.at(-1) ?? after}`,
					through,
					PENDING_AUDIT_PAGE,
				),
			);
			ids.push(...rows.map((row) => String(row.id)));
			if (rows.length < PENDING_AUDIT_PAGE) return ids;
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

			const delay = this.parkingWakeAt - performance.now();
			if (delay > 0) await this.pause(delay);
			const batch = await this.binding.reserve(this.options.readCount);
			if (this.opening || this.shutdown.signal.aborted) {
				batch.release();
				continue;
			}
			const reclaim =
				this.routes.live.pendingCursor === undefined &&
				this.routes.replay.pendingCursor === undefined &&
				this.schedule.reclaimNext();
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
			if (await this.holdIntake(batch)) return;
			const own = this.routes.own();
			if (own) {
				await this.readOwnPending(batch, own.route, own.cursor);
			} else if (reclaim) {
				await this.reclaimTurn(batch, this.routes.claim());
			} else {
				if (this.routes.inspectDue) {
					await this.withReadDeadline("xInfoReplay", async (client) => {
						const groups = await client.xInfoGroups(this.routes.replay.stream);
						const [registered] = groups;
						if (!registered) throw missing("member replay group");
						if (groups.length !== 1 || String(registered.name) !== this.group)
							throw drift("exclusive member replay group");
						this.routes.inspect(registered.lag, registered.pending);
					});
				}
				await this.readTurn(batch, this.routes.fresh());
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

	private parkingCursor = 0;
	private readonly damagedSlots = new Map<number, string>();
	private async holdIntake(batch: DeliveryBatch): Promise<boolean> {
		const { key, revision, limit } = this.authority;
		const directory = { state: key, revision, limit };
		try {
			const { reply, check, session } = await this.withReadDeadline(
				"parkingIntake",
				async (c, check) => {
					if (
						this.recoverThrough === undefined &&
						this.routes.live.pendingCursor !== undefined
					) {
						const clock = await c.sendCommand(["TIME"]);
						check();
						this.recoverThrough = redisNow(clock);
					}
					// XREADGROUP is served at the noeviction ceiling, so without this empty
					// SETRANGE a fresh entry enters the PEL there. Redis refuses it with OOM
					// and it never creates or changes the key.
					const [slots] = await Promise.all([
						parkingSlots(c, directory),
						c.sendCommand(["SETRANGE", parkingAttemptKey(key), "0", ""]),
					]);
					check();

					const full = slots.every((x) => x !== null);
					if (
						!full &&
						(slots.every((x) => x === null) ||
							performance.now() < this.parkingAuditAt)
					)
						return { full };
					this.parkingAuditAt = performance.now() + 250;
					const [clock, incident] = await Promise.all([
						c.sendCommand(["TIME"]),
						getIncident(c, directory),
					]);
					const t = redisNow(clock);
					if (incident) {
						const [previous, reported] = await c.hmGet(key, [
							"incident",
							"reported",
						]);
						if (
							!previous ||
							String(previous) !== JSON.stringify(incident) ||
							(incident.status === "open" && String(reported) !== incident.id)
						) {
							await c.watch(key);
							try {
								const current = await getIncident(c, directory);
								if (current) {
									const notify =
										current.status === "open" &&
										String(await c.hGet(key, "reported")) !== current.id;
									check();
									await c
										.multi()
										.hSet(key, {
											incident: JSON.stringify(current),
											...(current.status === "open"
												? { "incident-open": current.id }
												: {}),
											...(notify ? { reported: current.id } : {}),
										})
										.exec();
									if (notify) this.probe.parkingIncident?.(current);
								}
							} finally {
								await c.unwatch();
							}
						}
					}
					const [active, reads] = await Promise.all([
						full && c.get(parkingAttemptKey(key)),
						this.readParkedSlots(c, directory, slots),
					]);
					for (let offset = 0; offset < limit; offset++) {
						const slot = (this.parkingCursor + offset) % limit,
							op = slots[slot],
							read = reads[slot];
						if (!op || !read) continue;
						const { route, id } = this.parkedSource(op);
						try {
							const [row, pendingRead] = read;
							if (row.status === "rejected") throw row.reason;
							const saved = row.value;
							if (!saved) {
								if (await parkingRecordMissing(c, directory, op, slot))
									throw new RedisParkingRowError(slot);
								continue;
							}
							const record = await reconcileParkingReceipt(
								c,
								{ key, sink: this.authority.sink, op, revision },
								saved,
								t,
								check,
							);
							if (!record) continue;
							this.damagedSlots.delete(slot);
							if (pendingRead.status === "rejected") throw pendingRead.reason;
							const pending = pendingRead.value;
							if (
								!pending.length &&
								(record.invokable || record.row.position)
							) {
								await c.watch([
									key,
									parkingRecordKey(key, slot),
									parkingFenceKey(key, slot),
									parkingStripeKey(directory, op),
									route.stream,
								]);
								try {
									const checked = await getParkingRow(c, directory, op, slot);
									if (
										checked &&
										(checked.invokable || checked.row.position) &&
										!(
											await c.xPendingRange(route.stream, this.group, id, id, 1)
										).length
									) {
										if (
											checked.invokable &&
											!(await retainedParkingSource(c, {
												stream: route.stream,
												route: route.kind,
												id,
												sourceHash: checked.row.sourceHash,
											}))
										)
											throw new RedisParkingRowError(slot);
										const commands = await retirementCommands(
											c,
											directory,
											op,
											checked.row,
										);
										check();
										const multi = c.multi();
										for (const cmd of commands) multi.addCommand(cmd);
										await multi.exec();
									}
								} finally {
									await c.unwatch();
								}
								continue;
							}
							if (!full || !pending.length || batch.remainingPullWaitMs() === 0)
								continue;
							if (
								!record.invokable &&
								!record.row.position &&
								(active || expired(record.row, t) || t < record.row.next)
							)
								continue;
							const recoverThrough =
								route.pendingCursor === undefined
									? undefined
									: this.recoverThrough;
							if (
								pending[0].millisecondsSinceLastDelivery <
									this.options.reclaim.minIdleTime &&
								(recoverThrough === undefined ||
									String(pending[0].consumer) !== this.options.consumerName)
							)
								continue;
							const entry = await claimParkingSource(
								c,
								{
									stream: route.stream,
									group: this.group,
									id,
									consumer: this.options.consumerName,
									minIdleTime: this.options.reclaim.minIdleTime,
									recoverThrough,
									key,
									revision,
									limit,
									operation: op,
								},
								check,
							);
							if (entry?.[0]) {
								this.parkingCursor = (slot + 1) % limit;
								return { full, route, entry: entry[0] };
							}
						} catch (cause) {
							if (!(cause instanceof RedisParkingRowError)) throw cause;
							if (this.damagedSlots.get(slot) !== op) {
								this.damagedSlots.set(slot, op);
								this.probe.healthCheckFailed(cause);
							}
						}
					}
					return { full };
				},
			);
			this.parkingFull = reply.full;
			this.refreshHealth();
			if (reply.route && reply.entry)
				await this.dispatchPending(
					reply.route,
					batch,
					[reply.entry],
					check,
					session,
				);
			else if (reply.full)
				this.parkingWakeAt =
					performance.now() + Math.min(250, this.options.reclaim.interval);
			return reply.full;
		} catch (e) {
			if (e instanceof WatchError) return true;
			this.parkingFull = true;
			this.refreshHealth();
			this.parkingWakeAt =
				performance.now() + Math.min(250, this.options.reclaim.interval);
			throw e;
		}
	}

	private readParkedSlots(
		c: ReadClient,
		directory: ParkingDirectory,
		slots: (string | null)[],
	) {
		return Promise.all(
			slots.map((op, slot) => {
				if (!op) return undefined;
				const { route, id } = this.parkedSource(op);
				return Promise.allSettled([
					getParkingRow(c, directory, op, slot),
					c.xPendingRange(route.stream, this.group, id, id, 1),
				]);
			}),
		);
	}

	private parkedSource(op: string) {
		const split = op.indexOf(":");
		return {
			route:
				op.slice(0, split) === "live" ? this.routes.live : this.routes.replay,
			id: op.slice(split + 1),
		};
	}

	// The deadline is armed around an awaited read-client command and cleared when
	// it settles, so it never spans handler dispatch: both turns await their command
	// before dispatch, and acks leave on the write client.
	private async withReadDeadline<T>(
		operation: string,
		work: (client: ReadClient, check: () => void) => Promise<T>,
	): Promise<{ reply: T; check: () => void; session: AbortSignal }> {
		const deadline = this.options.readDeadline;
		const client = this.readClient;
		let disarm = () => {};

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
					const reply = await work(client, check);
					check();
					return { reply, check, session };
				})(),
				new Promise<never>((_resolve, reject) => {
					disarm = this.timer.after(deadline, () =>
						reject(new ReadDeadlineError(operation, deadline)),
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
			disarm();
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
				this.routes.replaced();
				this.recoverThrough = undefined;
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

	private async readTurn(
		batch: DeliveryBatch,
		route: RedisReadRoute,
	): Promise<void> {
		const { reply, check, session } = await this.withReadDeadline(
			"xReadGroup",
			async (client) => {
				const remaining = batch.remainingPullWaitMs();
				if (remaining === 0) return this.missedPullWindow();
				const block = this.routes.blockMs(
					this.schedule.blockMs(Math.min(this.options.readTimeout, remaining)),
				);
				return client.sendCommand<[Buffer, StreamEntry[]][] | null>([
					"XREADGROUP",
					"GROUP",
					this.group,
					this.options.consumerName,
					"COUNT",
					String(batch.count),
					...(block > 0 ? ["BLOCK", String(block)] : []),
					"STREAMS",
					route.stream,
					">",
				]);
			},
		);
		this.routes.read(route, reply?.[0]?.[1]?.length ?? 0);
		for (const [, entries] of reply ?? [])
			for (const entry of entries) {
				this.observe(route, entry[0]);
				this.brokerThroughput.hit();
				this.throughput.hit();
				this.dispatch(route, batch, entry, 1, check, session);
			}
	}

	private observe(route: RedisReadRoute, id: Buffer | string): void {
		if (route.kind === "live") this.gaps?.observe(idOf(id));
	}

	private async readOwnPending(
		batch: DeliveryBatch,
		route: RedisReadRoute,
		cursor: string,
	): Promise<void> {
		const { reply, check, session } = await this.withReadDeadline(
			"readOwnPending",
			async (client, check) => {
				if (batch.remainingPullWaitMs() === 0) return this.missedPullWindow();
				const rows = await client.xPendingRange(
					route.stream,
					this.group,
					`(${cursor}`,
					"+",
					batch.count,
					{ consumer: this.options.consumerName },
				);
				const entries: StreamEntry[] = [];
				let last = cursor;
				for (const row of rows) {
					const id = idOf(row.id),
						operation = `${route.kind}:${id}`;
					const claimed = await claimParkingSource(
						client,
						{
							stream: route.stream,
							group: this.group,
							id,
							consumer: this.options.consumerName,
							minIdleTime: this.options.reclaim.minIdleTime,
							...this.authority,
							operation,
							recoverThrough: this.recoverThrough,
						},
						check,
					);
					if (claimed === undefined) return { entries, last };
					last = id;
					this.observe(route, id);
					if (claimed[0]) entries.push(claimed[0]);
					else if (!(await client.xRange(route.stream, id, id))?.length)
						this.report(route, id, "trimmed-pending");
				}
				return { entries, last: rows.length ? last : undefined };
			},
		);
		if (!reply) return;
		this.consecutiveReadFailures = 0;
		this.refreshHealth();
		await this.dispatchPending(route, batch, reply.entries, check, session);
		route.pendingCursor =
			reply.last === undefined ? undefined : idOf(reply.last);
	}

	private async missedPullWindow(): Promise<null> {
		// Repeated scheduler delays can exhaust even a valid grant. Let timers,
		// native I/O and shutdown run before this reader requests a new one.
		await this.pause(1);
		return null;
	}

	private pause(ms: number): Promise<void> {
		const signal = this.shutdown.signal;
		if (signal.aborted) return Promise.reject(signal.reason);

		return new Promise((resolve, reject) => {
			const abort = () => {
				disarm();
				reject(signal.reason);
			};
			const disarm = this.timer.after(ms, () => {
				signal.removeEventListener("abort", abort);
				resolve();
			});
			signal.addEventListener("abort", abort, { once: true });
		});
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
		await this.pause(this.readBackoff(this.consecutiveReadFailures));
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

	private async reclaimTurn(
		batch: DeliveryBatch,
		route: RedisReadRoute,
	): Promise<void> {
		const { reply, check, session } = await this.withReadDeadline(
			"xAutoClaim",
			async (client) => {
				if (batch.remainingPullWaitMs() === 0) return this.missedPullWindow();
				return client.sendCommand<[Buffer, StreamEntry[], Buffer[]]>([
					"XAUTOCLAIM",
					route.stream,
					this.group,
					this.options.consumerName,
					String(this.options.reclaim.minIdleTime),
					route.reclaimCursor,
					"COUNT",
					String(batch.count),
				]);
			},
		);
		if (!reply) return;
		const [next, pending, deleted] = reply;
		const nextCursor = idOf(next);
		route.reclaimCursor = nextCursor === "0-0" ? "0" : nextCursor;
		for (const [id] of pending) this.observe(route, id);
		for (const deletedId of deleted ?? []) {
			this.observe(route, deletedId);
			this.report(route, idOf(deletedId), "trimmed-pending");
		}
		const delivered = await this.dispatchPending(
			route,
			batch,
			pending,
			check,
			session,
		);
		if (delivered) this.probe.reclaimed(delivered);
	}

	private async dispatchPending(
		route: RedisReadRoute,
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
					pending.map(([id]) => this.deliveryCount(route, client, idOf(id))),
				);
			},
		);
		let delivered = 0;
		for (const [index, entry] of pending.entries()) {
			const count = counts[index];
			if (count === undefined) continue;
			this.dispatch(route, batch, entry, count, check, session);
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
			this.sockets.close().finally(() => this.finalAudit()),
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

	private async finalAudit(): Promise<void> {
		try {
			await this.auditGaps();
		} catch (error) {
			this.probe.healthCheckFailed(error);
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
		route: RedisReadRoute,
		client: ReadClient,
		id: string,
	): Promise<number | undefined> {
		const pending = await client.xPendingRange(
			route.stream,
			this.group,
			id,
			id,
			1,
		);
		const entry = pending[0];
		if (!entry || idOf(entry.id) !== id)
			this.report(route, id, "missing-pending");
		else if (String(entry.consumer) !== this.options.consumerName)
			this.report(route, id, "changed-owner");
		else if (
			Number.isSafeInteger(entry.deliveriesCounter) &&
			entry.deliveriesCounter >= 2
		)
			return entry.deliveriesCounter;
		else this.report(route, id, "invalid-count");
		return undefined;
	}

	private report(
		route: RedisReadRoute,
		id: string,
		reason: RedisDeliveryIssue["reason"],
		admission?: DeliveryAdmissionError["reason"],
	): void {
		this.probe.deliveryIssue?.({
			stream: route.stream,
			group: this.group,
			id,
			reason,
			...(admission === undefined ? {} : { admission }),
		});
	}

	private dispatch(
		route: RedisReadRoute,
		batch: DeliveryBatch,
		[nativeId, fields]: StreamEntry,
		deliveryCount: number,
		check: () => void,
		session: AbortSignal,
	): void {
		const id = idOf(nativeId);
		const raw = redisDeliveryFields(fields, route.kind);
		if (!raw) {
			this.report(route, id, "oversized");
			return;
		}
		let entered = false;
		void batch
			.run(async (admitted) => {
				check();
				const execution = guardDeliveryExecution(admitted, check);
				execution.assertCanInvoke();
				const disposition = this.disposition(
					{
						route: route.kind,
						stream: route.stream,
						group: this.group,
						id,
						consumer: this.options.consumerName,
						count: deliveryCount,
						body: raw.body,
						format: raw.invalidFrame?.format,
						replayId: raw.replayId,
					},
					execution,
					(full) => {
						this.parkingFull = full;
						this.refreshHealth();
					},
				);
				const settle = () => disposition.execution.assertCanSettle();
				const message = new RedisDeliveredMessage({
					disposition,
					topic: this.topic,
					id,
					body: raw.body,
					deliveryCount,
					ack: () => disposition.ack(() => this.scheduleAck(route, id, settle)),
					releaseRetry: () => disposition.nack(),
					park: (topic, frame) => disposition.park(topic, frame),
					instanceId: this.instanceId,
					execution: disposition.execution,
					generation: this.options.generation,
					invalidFrame: raw.invalidFrame,
					route: route.kind,
					replayId: raw.replayId,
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
				if (this.shutdown.signal.aborted) return;

				if (entered) this.report(route, id, "dispatch-failed");
				else
					this.report(
						route,
						id,
						"admission-refused",
						cause instanceof DeliveryAdmissionError ? cause.reason : undefined,
					);
			});
	}

	// Handlers can await their own acknowledgement. Flush in a microtask, then
	// swap the batch before sending so another acknowledgement cannot join it.
	private scheduleAck(
		route: RedisReadRoute,
		id: string,
		check: () => void,
	): Promise<void> {
		try {
			check();
		} catch (cause) {
			return Promise.reject(new SettlementUnconfirmedError(cause));
		}
		const batch = route.acks;
		if (batch.size >= 16)
			return Promise.reject(
				new SettlementUnconfirmedError(
					new Error("Redis acknowledgement batch is full"),
				),
			);

		if (batch.size === 0) {
			const deadline = performance.now() + this.options.settlement.timeoutMs;
			queueMicrotask(() => this.flushAcks(route, deadline));
		}
		return batch.add(id, check);
	}

	private async flushAcks(
		route: RedisReadRoute,
		deadline: number,
	): Promise<void> {
		const batch = route.acks;
		route.acks = new AckBatch();
		try {
			await batch.submit((ids) =>
				this.connection.control.execute(deadline, (writer) =>
					writer.xAck(route.stream, this.group, ids),
				),
			);
		} catch (error) {
			const reason = commandFailure(error);
			if (reason) this.fail(reason, error);
		}
	}
}
