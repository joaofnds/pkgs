import {
	Bytes,
	DeadLetter,
	DeliveryDisposition,
	DeliveryExecution,
	Envelope,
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
import {
	execNative,
	expired,
	getBinary,
	getParkingRow,
	matchesParkingFrame,
	owned,
	ParkingRow,
	ParkingSource,
	parkingSlots,
	redisNow,
	retirementFields,
	transaction,
	watchedTransaction,
} from "./redis-parking-native";
import { drift, RedisRegistration } from "./redis-registration";
import { compareStreamIds } from "./stream-id";

export class RedisParkingDisposition implements DeliveryDisposition {
	private readonly key: string;
	private readonly guard: string;
	private readonly sink: string;
	private readonly op: string;
	private readonly retryDelay: RetryDelayPolicy;
	private charged = false;
	private readonly deliveryToken = crypto.randomUUID();
	private sourceSlot?: number;
	private get fence() {
		if (this.sourceSlot === undefined)
			throw new RedisCommandRefused("Missing native delivery fence");
		return `${this.key}:slot:${this.sourceSlot}`;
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
		private readonly execution: DeliveryExecution,
		private readonly source: ParkingSource,
		private readonly settlementTimeoutMs: number,
		private readonly observeCapacity: (full: boolean) => void,
		private readonly leaseMs: number,
		private readonly maintenanceFailed: (cause: unknown) => void,
	) {
		const { initialMs, maximumMs } = member.parkingRetry;
		this.retryDelay = new RetryDelayPolicy({ initialMs, maximumMs });
		this.key = registration.addresses.parkingState(member.parking);
		this.guard = `${this.key}:attempt`;
		this.sink = registration.addresses.stream(member.parking);
		this.op = `${source.route}:${source.id}`;
	}
	private candidate(at: number) {
		const s = this.source;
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
		raw?: Bytes,
	): Promise<"invoke" | "settle" | "held" | "resume-parking"> {
		this.execution.assertCanInvoke();
		const p = this.member.parkingRetry,
			deadline = performance.now() + this.settlementTimeoutMs;
		try {
			return await watchedTransaction(
				this.connection.control,
				deadline,
				[this.key, this.source.stream],
				(c) =>
					Promise.all([
						parkingSlots(c, this.key, this.registration.revision, p.maxPending),
						getParkingRow(c, this.key, this.op),
						c.sendCommand(["TIME"]),
						owned(c, this.source, this.leaseMs),
					]),
				async (c, [slots, record, clock, remainingLease]) => {
					const t = redisNow(clock),
						free = slots.indexOf(null);
					this.observeCapacity(free < 0);
					if (slots.indexOf(this.op) !== (record?.row.slot ?? -1))
						throw drift("parking slot ownership");
					const slot = record?.row.slot ?? free;
					if (slot < 0) return "held";
					const fence = `${this.key}:slot:${slot}`;
					const grant = [
						"SET",
						fence,
						this.deliveryToken,
						"PXAT",
						String(t + remainingLease),
					];
					this.sourceSlot = slot;
					if (record) {
						if (
							!record.invokable &&
							!record.row.position &&
							(expired(record.row, t) || record.row.next > t)
						)
							return "held";
						const commands: (string | Buffer)[][] = [grant];
						if (
							record.invokable &&
							record.row.originalCount !== this.source.count
						) {
							const refreshed = {
								...record.row,
								originalCount: this.source.count,
								template: raw === undefined,
							};
							commands.push([
								"HSET",
								this.key,
								`m:${this.op}`,
								JSON.stringify(refreshed),
								`b:${this.op}`,
								Buffer.from(raw ?? this.candidate(t)),
							]);
						}
						this.execution.assertCanInvoke();
						await execNative(c, commands);
						this.charged = true;
						return record.invokable
							? "invoke"
							: record.row.position
								? "settle"
								: "resume-parking";
					}
					if (free < 0) return "held";
					const row: ParkingRow = {
						slot: free,
						originalCount: this.source.count,
						attempts: 0,
						totalAttempts: 0,
						episode: 1,
						limit: p.maxAttempts,
						last: t,
						next: t,
						template: raw === undefined,
					};
					this.execution.assertCanInvoke();
					await execNative(c, [
						[
							"HSET",
							this.key,
							`s:${free}`,
							this.op,
							`m:${this.op}`,
							JSON.stringify(row),
							`v:${this.op}`,
							"before-handler",
							`b:${this.op}`,
							Buffer.from(raw ?? this.candidate(t)),
						],
						grant,
					]);
					this.charged = true;
					this.observeCapacity(slots.filter((x) => x === null).length === 1);
					return "invoke";
				},
			);
		} catch (e) {
			this.observeCapacity(true);
			throw e;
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
					[this.key, this.source.stream, this.fence],
					(c) => this.selectPermanent(c),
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
		const tx = <T>(keys: string[], work: (c: WriteClient) => Promise<T>) => {
			pending++;
			return transaction(lane, end, keys, work, () => {
				pending--;
				release();
			});
		};
		try {
			const token = crypto.randomUUID();
			const reservation = await tx(
				[this.key, this.guard, this.source.stream, this.fence],
				(client) => this.reserveAttempt(client, token, end, frame),
			);
			if (!reservation) return;
			const { body } = reservation;
			let row: ParkingRow & { target: string } = reservation.row;
			try {
				for (;;) {
					const target = row.target;
					const next = await tx(
						[
							this.key,
							this.guard,
							this.source.stream,
							this.sink,
							this.registration.addresses.routeKey(this.sink),
							this.fence,
						],
						(client) => this.appendReserved(client, token, row, target, body),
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
			await tx([this.key, this.guard], async (c) => {
				const current = await getParkingRow(c, this.key, this.op);
				if (current?.row.token !== token)
					throw new RedisCommandRefused("Unconfirmed parking receipt");
				const confirmed = { ...row, position: row.target, issue: "confirmed" };
				this.execution.assertCanSettle();
				await execNative(c, [
					["HSET", this.key, `m:${this.op}`, JSON.stringify(confirmed)],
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
	// prewritten original and cause/count survive a crash before the full
	// application frame is saved. The fallback is stamped at native parking.
	private async selectPermanent(c: WriteClient) {
		const record = await getParkingRow(c, this.key, this.op);
		if (!record) throw new RedisCommandRefused("Missing parking credit");
		if (!record.invokable) return;
		await owned(c, this.source, this.leaseMs);
		await this.verifyFence(c);
		this.execution.assertCanSettle();
		const [selected] = await execNative(c, [
			["HDEL", this.key, `v:${this.op}`],
		]);
		if (selected !== 1)
			throw new RedisCommandRefused("Unconfirmed permanent disposition");
	}

	private async reserveAttempt(
		c: WriteClient,
		token: string,
		end: number,
		frame?: Bytes,
	) {
		await this.verifyFence(c);
		const [record, active, clock, principal, lease] = await Promise.all([
			getParkingRow(c, this.key, this.op),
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
		const stored =
			frame && row.template
				? Buffer.from(frame)
				: await getBinary(c, this.key, `b:${this.op}`);
		if (!stored) throw new RedisCommandRefused("Missing retained parking body");
		let body = stored;
		if (row.template && !frame) {
			const held = DeadLetter.parse(stored);
			body = Buffer.from(
				new DeadLetter({
					body: held.body,
					details: { ...held.details, parkedAt: new Date(t) },
				}).toBytes(),
			);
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
		const result = await execNative(c, [
			[
				"HSET",
				this.key,
				`m:${this.op}`,
				JSON.stringify(reserved),
				`b:${this.op}`,
				body,
				`o:${this.op}`,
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
			await execNative(c, [
				["HSET", this.key, `m:${this.op}`, JSON.stringify(next)],
			]);
			return next;
		}
		this.execution.assertCanSettle();
		const [published] = await execNative(c, [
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
			[this.key, this.guard],
			async (c) => {
				const record = await getParkingRow(c, this.key, this.op);
				if (record?.row.token !== token) return;
				const clear =
					(await c.get(this.guard)) === token ? [["DEL", this.guard]] : [];
				if (issue === "capacity") {
					await execNative(c, [["HDEL", this.key, `o:${this.op}`], ...clear]);
					return;
				}
				const refused = { ...record.row, issue };
				await execNative(c, [
					["HSET", this.key, `m:${this.op}`, JSON.stringify(refused)],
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
		let ackConfirmed = false;
		const end = performance.now() + this.settlementTimeoutMs;
		try {
			await watchedTransaction(
				this.connection.control,
				end,
				[this.key, this.fence],
				(c) =>
					Promise.all([
						getParkingRow(c, this.key, this.op),
						owned(c, this.source, this.leaseMs),
						this.verifyFence(c),
						c.hGet(this.key, `s:${this.sourceSlot}`),
					]),
				async (c, [record, , , occupant]) => {
					if (!record || (!record.invokable && (!ack || !record.row.position)))
						throw new RedisCommandRefused("Unsettled parking decision");
					if (record.row.slot !== this.sourceSlot || occupant !== this.op)
						throw drift("parking slot ownership");
					this.execution.assertCanSettle();
					if (ack) {
						const [result] = await execNative(c, [
							["XACK", this.source.stream, this.source.group, this.source.id],
						]);
						if (result !== 1)
							throw new RedisCommandRefused("Original XACK was not confirmed");
						ackConfirmed = true;
					} else
						await execNative(c, [
							await retirementFields(
								c,
								this.key,
								this.registration.revision,
								this.member.parkingRetry.maxPending,
								this.op,
								record.row,
								{ slot: this.sourceSlot, occupant },
							),
						]);
				},
			);
			if (ack)
				await watchedTransaction(
					this.connection.control,
					end,
					[this.key, this.fence],
					(c) =>
						Promise.all([
							getParkingRow(c, this.key, this.op),
							c.xPendingRange(
								this.source.stream,
								this.source.group,
								this.source.id,
								this.source.id,
								1,
							),
							c.hGet(this.key, `s:${this.sourceSlot}`),
						]),
					async (c, [record, pending, occupant]) => {
						// Reusing a physical slot always replaces its grant. A sweeper
						// may already have reclaimed and reassigned a confirmed source.
						if (!record) return;
						if (pending.length)
							throw new RedisCommandRefused("Original remains pending");
						await execNative(c, [
							await retirementFields(
								c,
								this.key,
								this.registration.revision,
								this.member.parkingRetry.maxPending,
								this.op,
								record.row,
								{ slot: this.sourceSlot, occupant },
							),
						]);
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
