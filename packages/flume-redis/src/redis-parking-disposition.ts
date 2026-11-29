import {
	Bytes,
	DeadLetter,
	DeliveryAdmissionError,
	DeliveryDisposition,
	DeliveryExecution,
	Envelope,
	guardDeliveryExecution,
	MAX_PARKING_FRAME_BYTES,
	ManifestSubscription,
	PublishOutcomeError,
	PublishWindow,
	RetryDelayPolicy,
	SettlementUnconfirmedError,
	Topic,
	validateTopicFrame,
} from "@joaofnds/flume";
import { ErrorReply, RESP_TYPES } from "redis";
import type { WriteClient } from "./clients";
import { RedisCommandRefused } from "./redis-command-refused";
import { RedisConnection } from "./redis-connection";
import { admitParkingSource } from "./redis-parking-admission";
import {
	type ParkingDirectory,
	parkingAttemptKey,
	parkingFenceKey,
	parkingRecordKey,
	parkingStripeKey,
} from "./redis-parking-keys";
import {
	expired,
	getBinary,
	getParkingRow,
	matchesParkingFrame,
	NativeCommit,
	owned,
	ParkingRow,
	ParkingSource,
	redisNow,
	refuseParkingSlot,
	retirementCommands,
	transaction,
	watchedTransaction,
} from "./redis-parking-native";
import { retainedParkingSource } from "./redis-parking-original";
import { RedisRegistration } from "./redis-registration";
import { compareStreamIds } from "./stream-id";

export class RedisParkingDisposition implements DeliveryDisposition {
	private readonly key: string;
	private readonly guard: string;
	private readonly sink: string;
	private readonly op: string;
	private readonly retryDelay: RetryDelayPolicy;
	readonly execution: DeliveryExecution;
	private nativeDeadline = Infinity;
	private charged = false;
	private readonly deliveryToken = crypto.randomUUID();
	private sourceSlot?: number;
	private get slot() {
		if (this.sourceSlot === undefined)
			throw new RedisCommandRefused("Missing native delivery slot");
		return this.sourceSlot;
	}
	private get fence() {
		return parkingFenceKey(this.key, this.slot);
	}
	private get recordKey() {
		return parkingRecordKey(this.key, this.slot);
	}
	private get directory(): ParkingDirectory {
		return {
			state: this.key,
			revision: this.registration.revision,
			limit: this.member.parkingRetry.maxPending,
		};
	}
	private get stripe() {
		return parkingStripeKey(this.directory, this.op);
	}
	private record(c: WriteClient) {
		return getParkingRow(c, this.directory, this.op, this.slot);
	}
	private async verifyFence(client: WriteClient) {
		if ((await client.get(this.fence)) !== this.deliveryToken)
			throw new RedisCommandRefused("Native delivery lease expired or changed");
	}

	private attempted?: Promise<void>;
	constructor(
		private readonly connection: RedisConnection,
		private readonly window: PublishWindow,
		private readonly registration: RedisRegistration,
		private readonly member: ManifestSubscription,
		execution: DeliveryExecution,
		private readonly source: ParkingSource,
		private readonly settlementTimeoutMs: number,
		private readonly observeCapacity: (full: boolean) => void,
		private readonly leaseMs: number,
		private readonly maintenanceFailed: (cause: unknown) => void,
	) {
		this.execution = guardDeliveryExecution(execution, () => {
			if (execution.now() >= this.nativeDeadline)
				throw new DeliveryAdmissionError("lease");
		});
		const { initialMs, maximumMs } = member.parkingRetry;
		this.retryDelay = new RetryDelayPolicy({ initialMs, maximumMs });
		this.key = registration.addresses.parkingState(member.parking);
		this.guard = parkingAttemptKey(this.key);
		this.sink = registration.addresses.stream(member.parking);
		this.op = `${source.route}:${source.id}`;
	}
	private candidate(at: number, s: ParkingSource) {
		const details = {
			destination: this.member.parking.key(),
			deliveryCount: s.count,
			parkedAt: new Date(at),
		};
		try {
			if (s.format) throw new Error("native fields");
			const eventId = Envelope.parse(s.body).id.key(),
				invoked = s.count <= this.member.maxAttempts;
			return new DeadLetter({
				body: s.body,
				details: {
					...details,
					source: {
						cause: invoked ? "permanent-failure" : "attempts-exhausted",
						eventId,
					},
					handlerInvoked: invoked,
					replayId: s.replayId,
				},
			}).toBytes();
		} catch {
			return new DeadLetter({
				body: s.body,
				details: {
					...details,
					source: {
						cause: "invalid-envelope",
						brokerId: s.id,
						provenance: {
							generation: this.registration.receipt.generation,
							position: s.id,
							route: s.route,
							format: s.format ?? "native-body",
						},
					},
					handlerInvoked: false,
				},
			}).toBytes();
		}
	}
	begin() {
		return this.admit();
	}
	private async admit(
		frame?: Bytes,
	): Promise<"invoke" | "settle" | "held" | "resume-parking"> {
		this.execution.assertCanInvoke();
		try {
			const result = await admitParkingSource({
				lane: this.connection.control,
				state: this.key,
				revision: this.registration.revision,
				source: this.source,
				token: this.deliveryToken,
				execution: this.execution,
				policy: this.member.parkingRetry,
				leaseMs: this.leaseMs,
				deadline: performance.now() + this.settlementTimeoutMs,
				frame,
				observeCapacity: this.observeCapacity,
			});
			if (result.outcome !== "held") {
				this.sourceSlot = result.slot;
				this.nativeDeadline = Math.min(this.nativeDeadline, result.expires);
				this.execution.assertCanInvoke();
				this.charged = true;
			}
			return result.outcome;
		} catch (cause) {
			this.observeCapacity(true);
			throw cause;
		}
	}
	park(destination: Topic, frame: Bytes) {
		try {
			this.execution.assertCanSettle();
			if (!destination.equals(this.member.parking))
				throw new Error("Unregistered parking destination");
			validateTopicFrame(destination, frame);
		} catch (e) {
			return Promise.reject(new PublishOutcomeError("refused", e));
		}
		this.attempted ??= this.submit(frame);
		return this.attempted;
	}
	resumeParking() {
		this.attempted ??= this.submit();
		return this.attempted;
	}
	private async submit(frame?: Bytes) {
		const p = this.member.parkingRetry;
		// Selecting the already-charged source also works when the shared
		// publication window is saturated. Only a sink attempt takes that window.
		try {
			if (!this.charged) {
				const result = await this.admit(frame);
				if (result === "settle") return;
				if (result === "held")
					throw new RedisCommandRefused("No parking credit");
			}
			if (frame)
				await transaction(
					this.connection.control,
					performance.now() + this.settlementTimeoutMs,
					[this.recordKey, this.source.stream, this.fence],
					(c, commit) => this.selectPermanent(c, commit),
				);
		} catch (cause) {
			throw new PublishOutcomeError("refused", cause);
		}

		const window = this.window.transport(
			2 *
				((frame?.byteLength ?? MAX_PARKING_FRAME_BYTES) +
					Buffer.byteLength(this.key) +
					Buffer.byteLength(this.source.stream) +
					Buffer.byteLength(this.sink) +
					1024),
		);
		const end = Math.min(
			window.deadline,
			performance.now() + p.attemptTimeoutMs,
			performance.now() + this.settlementTimeoutMs,
		);
		const lane = this.connection.publisher;
		let pending = 0,
			done = false;
		const release = () => {
			if (done && !pending) window.release();
		};
		const tx = <T>(
			keys: string[],
			work: (c: WriteClient, commit: NativeCommit) => Promise<T>,
		) => {
			pending++;
			return transaction(lane, end, keys, work, () => {
				pending--;
				release();
			});
		};
		try {
			const token = crypto.randomUUID();
			const reservation = await tx(
				[this.recordKey, this.guard, this.source.stream, this.fence],
				(client, commit) =>
					this.reserveAttempt(client, commit, token, end, frame),
			);
			if (!reservation) return;
			const { body } = reservation;
			let row: ParkingRow & { target: string } = reservation.row;
			try {
				for (;;) {
					const target = row.target;
					const next = await tx(
						[
							this.recordKey,
							this.guard,
							this.source.stream,
							this.sink,
							this.registration.addresses.routeKey(this.sink),
							this.fence,
						],
						(client, commit) =>
							this.appendReserved(client, commit, token, row, target, body),
					);
					if (next === undefined) break;
					row = next;
				}
			} catch (e) {
				// Only known native refusals can be classified. A lost EXEC reply
				// leaves the attempt unknown for independent exact-ID reconciliation.
				const reason = String(e);
				if (
					/NOPERM|OOM|WRONGTYPE|no such key|Missing parking sink/i.test(reason)
				)
					await this.note(
						token,
						/NOPERM/.test(reason)
							? "permission"
							: /OOM/.test(reason)
								? "capacity"
								: "missing",
					).catch(() => {});
				throw e;
			}
			await tx([this.recordKey, this.guard], async (c, commit) => {
				const current = await this.record(c);
				if (current?.row.token !== token)
					throw new RedisCommandRefused("Unconfirmed parking receipt");
				const confirmed = { ...row, position: row.target, issue: "confirmed" };
				this.execution.assertCanSettle();
				await commit([
					["HSET", this.recordKey, "m", JSON.stringify(confirmed)],
					...((await c.get(this.guard)) === token ? [["DEL", this.guard]] : []),
				]);
			});
		} catch (e) {
			if (e instanceof PublishOutcomeError) throw e;
			throw new PublishOutcomeError(
				e instanceof RedisCommandRefused
					? "refused"
					: e instanceof ErrorReply
						? "rejected"
						: "unknown",
				e,
			);
		} finally {
			done = true;
			release();
		}
	}

	// HDEL can commit the permanent choice even at noeviction OOM. The
	// source fingerprint and count survive a crash before the full
	// application frame is saved. The fallback is rebuilt from the stream.
	private async selectPermanent(c: WriteClient, commit: NativeCommit) {
		const record = await this.record(c);
		if (!record) throw new RedisCommandRefused("Missing parking credit");
		if (!record.invokable) return;
		await owned(c, this.source, this.leaseMs);
		await this.verifyFence(c);
		this.execution.assertCanSettle();
		const [selected] = await commit([["HDEL", this.recordKey, "v"]]);
		if (selected !== 1)
			throw new RedisCommandRefused("Unconfirmed permanent disposition");
	}

	private async reserveAttempt(
		c: WriteClient,
		commit: NativeCommit,
		token: string,
		end: number,
		frame?: Bytes,
	) {
		await this.verifyFence(c);
		const [record, active, clock, principal, lease] = await Promise.all([
			this.record(c),
			c.get(this.guard),
			c.sendCommand(["TIME"]),
			c.sendCommand<string>(["ACL", "WHOAMI"]),
			owned(c, this.source, this.leaseMs),
		]);
		if (!record || record.invokable)
			throw new RedisCommandRefused("Missing parking decision");
		const row = record.row,
			t = redisNow(clock);
		if (row.position) return undefined;
		if (active !== null || expired(row, t) || row.next > t)
			throw new RedisCommandRefused("Parking attempt held");
		let body: Buffer;
		if (row.template && frame) body = Buffer.from(frame);
		else if (row.template) {
			const raw = await retainedParkingSource(
				c.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer }),
				{
					stream: this.source.stream,
					route: this.source.route,
					id: this.source.id,
					sourceHash: row.sourceHash,
				},
			);
			if (!raw)
				throw new RedisCommandRefused(
					"Original parking source is missing or changed",
				);
			body = Buffer.from(
				this.candidate(t, {
					...this.source,
					body: raw.body,
					format: raw.invalidFrame?.format,
					replayId: raw.replayId,
					count: row.originalCount,
				}),
			);
		} else {
			const stored = await getBinary(c, this.recordKey, "b");
			if (!stored)
				throw new RedisCommandRefused("Missing retained parking body");
			body = stored;
		}
		const ends = row.ends ?? t + this.member.parkingRetry.episodeTimeoutMs;
		const untilMs = Math.min(
			ends,
			t + lease,
			t + Math.floor(end - performance.now()),
		);
		if (untilMs <= t) throw new RedisCommandRefused("Parking deadline elapsed");
		const target = row.target ?? `${t}-0`;
		const attempt = row.attempts + 1;
		const reserved = {
			...row,
			template: false,
			ends,
			untilMs,
			target,
			attempts: attempt,
			totalAttempts: row.totalAttempts + 1,
			last: t,
			next: t + this.retryDelay.delay("parking", attempt),
			token,
			principal,
			issue: "unknown" as const,
		};

		this.execution.assertCanSettle();
		const result = await commit([
			[
				"HSET",
				this.recordKey,
				"m",
				JSON.stringify(reserved),
				"b",
				body,
				"o",
				token,
			],
			["SET", this.guard, token, "PXAT", String(untilMs)],
		]);
		if (result[1] !== "OK")
			throw new RedisCommandRefused("Unconfirmed parking attempt guard");
		return { body, row: reserved };
	}

	private async appendReserved(
		c: WriteClient,
		commit: NativeCommit,
		token: string,
		row: ParkingRow & { target: string },
		target: string,
		body: Buffer,
	) {
		await this.verifyFence(c);
		const [active, receipt, previous, info] = await Promise.all([
			c.get(this.guard),
			c.get(this.registration.addresses.routeKey(this.sink)),
			c
				.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
				.sendCommand<[Buffer, Buffer[]][]>([
					"XRANGE",
					this.sink,
					target,
					target,
				]),
			c.sendCommand<unknown[]>(["XINFO", "STREAM", this.sink]),
			owned(c, this.source, this.leaseMs),
		]);
		if (active !== token || receipt !== this.registration.revision)
			throw new RedisCommandRefused("Parking attempt guard changed");
		if (previous.length && matchesParkingFrame(previous[0][1], body, this.op))
			return;
		const index = info.indexOf("last-generated-id");
		if (index < 0) throw new RedisCommandRefused("Invalid parking stream");
		const frontier = String(info[index + 1]);
		if (compareStreamIds(target, frontier) <= 0) {
			// Even a delayed XADD cannot fill an ID at or behind this watched frontier.
			const [ms, sequence] = frontier.split("-").map(BigInt);
			const next = { ...row, target: `${ms}-${sequence + 1n}` };
			this.execution.assertCanSettle();
			await commit([["HSET", this.recordKey, "m", JSON.stringify(next)]]);
			return next;
		}
		this.execution.assertCanSettle();
		const [published] = await commit([
			[
				"XADD",
				this.sink,
				"NOMKSTREAM",
				target,
				"payload",
				body,
				"flume-park-source",
				this.op,
			],
		]);
		if (String(published) !== target)
			throw new RedisCommandRefused("Missing parking sink");
	}

	private async note(token: string, issue: ParkingRow["issue"]) {
		return transaction(
			this.connection.control,
			performance.now() + this.settlementTimeoutMs,
			[this.recordKey, this.guard],
			async (c, commit) => {
				const record = await this.record(c);
				if (record?.row.token !== token) return;
				const clear =
					(await c.get(this.guard)) === token ? [["DEL", this.guard]] : [];
				if (issue === "capacity") {
					await commit([["HDEL", this.recordKey, "o"], ...clear]);
					return;
				}
				const refused = { ...record.row, issue };
				await commit([
					["HSET", this.recordKey, "m", JSON.stringify(refused)],
					...clear,
				]);
			},
		);
	}
	async ack(ordinary: () => Promise<void>) {
		if (!this.charged) return ordinary();
		return this.retire(true);
	}
	async nack() {
		if (this.charged) await this.retire(false);
	}
	private async retire(ack: boolean) {
		let ackConfirmed = false,
			retired = false;
		const end = performance.now() + this.settlementTimeoutMs;
		try {
			await watchedTransaction(
				this.connection.control,
				end,
				[this.recordKey, this.fence, this.stripe],
				(c) =>
					Promise.all([
						this.record(c),
						owned(c, this.source, this.leaseMs),
						this.verifyFence(c),
						c.hGet(this.key, `s:${this.sourceSlot}`),
					]),
				async (c, [record, , , occupant], commit) => {
					if (!record || (!record.invokable && (!ack || !record.row.position)))
						throw new RedisCommandRefused("Unsettled parking decision");
					if (record.row.slot !== this.sourceSlot || occupant !== this.op)
						return refuseParkingSlot(c);
					const retirement =
						!ack || record.invokable
							? await retirementCommands(
									c,
									this.directory,
									this.op,
									record.row,
									{ slot: this.sourceSlot, occupant, record },
								)
							: [];
					this.execution.assertCanSettle();
					if (!ack) {
						await commit(retirement);
						return;
					}

					const [result] = await commit([
						["XACK", this.source.stream, this.source.group, this.source.id],
						...retirement,
					]);
					if (result !== 1)
						throw new RedisCommandRefused("Original XACK was not confirmed");
					ackConfirmed = true;
					retired = retirement.length > 0;
				},
			);
			if (ack && !retired)
				await watchedTransaction(
					this.connection.control,
					end,
					[this.recordKey, this.fence, this.stripe],
					(c) =>
						Promise.all([
							this.record(c),
							c.xPendingRange(
								this.source.stream,
								this.source.group,
								this.source.id,
								this.source.id,
								1,
							),
							c.hGet(this.key, `s:${this.sourceSlot}`),
						]),
					async (c, [record, pending, occupant], commit) => {
						// Reusing a physical slot always replaces its grant. A sweeper
						// may already have reclaimed and reassigned a confirmed source.
						if (!record) return;
						if (pending.length)
							throw new RedisCommandRefused("Original remains pending");
						await commit(
							await retirementCommands(c, this.directory, this.op, record.row, {
								slot: this.sourceSlot,
								occupant,
								record,
							}),
						);
					},
				);
		} catch (e) {
			if (ackConfirmed) {
				this.maintenanceFailed(e);
				return;
			}
			throw new SettlementUnconfirmedError(e);
		}
	}
}
