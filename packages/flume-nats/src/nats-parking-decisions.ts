import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
	DeliveryDisposition,
	isReplayId,
	MAX_PARKING_FRAME_BYTES,
	ManifestSubscription,
	PublishAdmissionError,
	PublishOutcomeError,
	RetryDelayPolicy,
	Topic,
	validateTopicFrame,
} from "@joaofnds/flume";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import { headers } from "@nats-io/nats-core";
import { ParkingIncident } from "./broker-probe";
import { addressFor } from "./nats-address";
import { natsFailureReason } from "./nats-failure-reason";
import { isRejected } from "./nats-publish-rejection";
import { NatsSession } from "./nats-session";
import { NatsTopology } from "./nats-topology";
import { requireMatch } from "./nats-topology-profile";
import {
	idleParkingGrantMs,
	ParkingGrant,
	ParkingReturn,
	ParkingSeat,
	ParkingSeats,
	waitForParkingContention,
} from "./parking-seats";
import { canWriteParking, parkingWriter } from "./parking-write-permission";

const decisionHeader = "Flume-Park-Id";
/** The original has a durable parking decision and remains protected by its lease. */
export class RetainedParkingError extends PublishOutcomeError {
	constructor(cause: unknown) {
		super(
			cause instanceof PublishOutcomeError ? cause.outcome : "refused",
			cause,
		);
	}
}
export const parkingFenceHeader = "Flume-Park-Fence";
type Route = "live" | "replay";
export interface ParkingPosition {
	readonly route: Route;
	readonly position: string;
}

interface Entry {
	key: string;
	id: string;
	prefix: string;
	bodyHash: string;
	bytes: number;
	original: boolean;
	started: number;
	until: number;
	attempts: number;
	next: number;
	confirmed: boolean;
	ackReply?: string;
	parkedSequence?: number;
	trial?: number;
	writer?: string;
	challenge?: { nonce: string; until: number; after: number };
}
interface Active {
	key: string;
	token: string;
	base: number;
	expires: number;
}
interface State {
	version: 1;
	entries: Entry[];
	grants?: ParkingGrant[];
	active?: Active;
	incident?: ParkingIncident & { resolvedAt?: number };
}
interface Snapshot {
	row: State;
	sequence: number;
	now: number;
	maxSize: number;
	readAt: number;
}
function sourceKey(source: ParkingPosition) {
	requireMatch(
		(source.route === "live" || source.route === "replay") &&
			/^[1-9][0-9]*$/.test(source.position) &&
			Number.isSafeInteger(Number(source.position)),
		"parking.source",
	);
	return `${source.route}/${source.position}`;
}
function conflict(cause: unknown) {
	return (
		cause instanceof JetStreamApiError &&
		cause.code === JetStreamApiCodes.StreamWrongLastSequence
	);
}
class ParkingWriterBusy extends PublishAdmissionError {
	constructor() {
		super("capacity");
	}
}
function refused(cause: unknown) {
	return (
		conflict(cause) ||
		isRejected(cause) ||
		natsFailureReason(cause, "failed") === "refused"
	);
}

/** A registered control stream keeps a single snapshot. The server serializes every change. */
export class NatsParkingDecisions {
	private readonly control;
	private readonly sink;
	private readonly timeout: number;
	private readonly retryDelay: RetryDelayPolicy;
	constructor(
		private readonly topology: NatsTopology,
		private readonly member: ManifestSubscription,
		private readonly connected: () => NatsSession,
		settlementMs = member.parkingRetry.attemptTimeoutMs,
		private readonly report?: (incident: ParkingIncident) => void,
		private readonly seats?: ParkingSeats,
	) {
		const { initialMs, maximumMs } = member.parkingRetry;
		this.retryDelay = new RetryDelayPolicy({ initialMs, maximumMs });
		this.timeout = Math.min(settlementMs, member.parkingRetry.attemptTimeoutMs);
		this.control = addressFor(
			member.parking,
			topology.manifest.generation,
			"control",
		);
		this.sink = addressFor(member.parking, topology.manifest.generation);
	}
	private async snapshot(): Promise<Snapshot> {
		const readAt = performance.now();
		const session = this.connected();
		const info = await this.topology.inspectStream(
			session.jsm,
			this.member.parking,
			"control",
		);
		let sequence = info.state.last_seq;
		let now = Date.parse(info.ts ?? "");
		requireMatch(Number.isSafeInteger(now), "parking.serverTime");
		const maxSize = info.config.max_msg_size;
		if (!sequence)
			return {
				row: { version: 1, entries: [] },
				sequence,
				now,
				maxSize,
				readAt,
			};
		const saved = await this.connected().jsm.streams.getMessage(
			this.control.stream.name,
			{ last_by_subj: this.control.subject },
		);
		if (!saved) throw new PublishAdmissionError("capacity");
		if (saved.seq > sequence) {
			// A parallel grant can advance the head between INFO and GET. Recheck
			// the registered stream, then fence any write on the actual stored row.
			const latest = await this.topology.inspectStream(
				this.connected().jsm,
				this.member.parking,
				"control",
			);
			requireMatch(latest.state.last_seq >= saved.seq, "parking.controlSource");
			now = Date.parse(latest.ts ?? "");
			requireMatch(Number.isSafeInteger(now), "parking.serverTime");
			sequence = saved.seq;
		}
		requireMatch(
			saved.seq === sequence && saved.subject === this.control.subject,
			"parking.controlSource",
		);
		const row: State = JSON.parse(saved.string());
		requireMatch(
			row?.version === 1 &&
				Array.isArray(row.entries) &&
				row.entries.length <= this.member.parkingRetry.maxPending &&
				row.entries.every(
					(e) =>
						e &&
						/^(live|replay)\/[1-9][0-9]{0,15}$/.test(e.key) &&
						isReplayId(e.id) &&
						isReplayId(e.bodyHash) &&
						typeof e.prefix === "string" &&
						e.prefix.length <= Math.ceil(MAX_PARKING_FRAME_BYTES / 3) * 4 &&
						typeof e.original === "boolean" &&
						Number.isSafeInteger(e.bytes) &&
						e.bytes >= 0 &&
						e.bytes <= MAX_PARKING_FRAME_BYTES &&
						Number.isSafeInteger(e.attempts) &&
						e.attempts >= 0 &&
						Number.isSafeInteger(e.next) &&
						Number.isSafeInteger(e.started) &&
						Number.isSafeInteger(e.until) &&
						e.until > e.started &&
						typeof e.confirmed === "boolean" &&
						(e.ackReply === undefined ||
							(typeof e.ackReply === "string" && e.ackReply.length <= 1024)) &&
						(e.parkedSequence === undefined ||
							(e.confirmed &&
								Number.isSafeInteger(e.parkedSequence) &&
								e.parkedSequence > 0)) &&
						(e.trial === undefined || Number.isSafeInteger(e.trial)),
				) &&
				new Set(row.entries.map((e) => e.key)).size === row.entries.length &&
				(row.active === undefined ||
					(row.entries.some((e) => e.key === row.active?.key) &&
						typeof row.active.token === "string" &&
						row.active.token.length === 36 &&
						Number.isSafeInteger(row.active.base) &&
						row.active.base >= 0 &&
						Number.isSafeInteger(row.active.expires))),
			"parking.controlRecord",
		);
		requireMatch(
			!row.grants ||
				(Array.isArray(row.grants) &&
					row.grants.length <= this.member.parkingRetry.maxPending &&
					row.grants.every(
						(g) =>
							typeof g.token === "string" &&
							Number.isSafeInteger(g.units) &&
							g.units > 0 &&
							Number.isSafeInteger(g.until) &&
							(g.returned === undefined ||
								(Number.isSafeInteger(g.returned) && g.returned >= 0)),
					)),
			"parking.seats",
		);
		row.grants = row.grants?.filter((g) => g.until > now);
		return { row, sequence, now, maxSize, readAt };
	}
	private async save(snap: Snapshot, deadline = Infinity) {
		const frame = new TextEncoder().encode(JSON.stringify(snap.row));
		if (frame.length + 420 > snap.maxSize)
			throw new PublishAdmissionError("capacity");
		const session = this.connected();
		await session.requests.control(async () => {
			this.connected();
			if (performance.now() >= deadline)
				throw new PublishAdmissionError("reservation");
			const ack = await session.js.publish(this.control.subject, frame, {
				expect: {
					streamName: this.control.stream.name,
					lastSequence: snap.sequence,
				},
				timeout: Math.max(
					1,
					Math.min(this.timeout, Math.floor(deadline - performance.now())),
				),
				retries: 1,
			});
			requireMatch(
				ack.stream === this.control.stream.name &&
					ack.seq === snap.sequence + 1 &&
					!ack.duplicate,
				"parking.controlReceipt",
			);
		});
	}
	private async sinkInfo() {
		return this.topology.inspectStream(
			this.connected().jsm,
			this.member.parking,
		);
	}
	private async commit(
		key: string,
		token: string,
		base: number,
		confirmed: boolean,
	) {
		const deadline = performance.now() + this.timeout;
		for (let attempt = 1; ; attempt++) {
			const snap = await this.snapshot();
			if (
				snap.row.active?.key !== key ||
				snap.row.active.token !== token ||
				snap.row.active.base !== base
			)
				return false;
			const entry = snap.row.entries.find((e) => e.key === key);
			requireMatch(entry !== undefined, "parking.decision");
			if (confirmed) {
				entry.confirmed = true;
				entry.parkedSequence = base + 1;
				if (
					snap.row.incident &&
					snap.row.incident.resolvedAt === undefined &&
					snap.row.entries.every((e) => e.confirmed)
				)
					snap.row.incident.resolvedAt = snap.now;
			}
			delete snap.row.active;
			try {
				await this.save(snap, deadline);
				return true;
			} catch (cause) {
				if (!conflict(cause) || performance.now() >= deadline) throw cause;
				await waitForParkingContention(attempt, deadline);
			}
		}
	}
	private async send(
		frame: Uint8Array,
		header: string,
		id: string,
		base: number,
		deadline: number,
	) {
		const session = this.connected();
		const meta = headers();
		meta.set(header, id);
		return session.requests.control(async () => {
			this.connected();
			const remaining = Math.floor(deadline - performance.now());
			if (remaining < 1) throw new PublishAdmissionError("deadline");
			const ack = await session.js.publish(this.sink.subject, frame, {
				expect: { streamName: this.sink.stream.name, lastSequence: base },
				headers: meta,
				timeout: Math.min(this.timeout, remaining),
				retries: 1,
			});
			requireMatch(
				ack.stream === this.sink.stream.name &&
					ack.seq === base + 1 &&
					!ack.duplicate,
				"parking.sinkReceipt",
			);
		});
	}
	private async resolveActive(snap: Snapshot) {
		const active = snap.row.active;
		if (!active) return true;
		const entry = snap.row.entries.find((e) => e.key === active.key);
		requireMatch(entry !== undefined, "parking.active");
		const sink = await this.sinkInfo();
		if (sink.state.last_seq > active.base) {
			const msg = await this.connected().jsm.streams.getMessage(
				this.sink.stream.name,
				{ seq: active.base + 1 },
			);
			// An already reclaimed prefix offers no proof of publication. Keep the decision.
			const confirmed =
				msg?.subject === this.sink.subject &&
				msg.header?.get(decisionHeader) === entry.id;
			return this.commit(
				entry.key,
				active.token,
				active.base,
				Boolean(confirmed),
			);
		}
		return false;
	}
	async incident() {
		const incident = (await this.snapshot()).row.incident;
		if (!incident) return;
		const { id, subject, route, position, attempts, elapsedMs, resolvedAt } =
			incident;
		sourceKey({ route, position });
		requireMatch(
			typeof id === "string" &&
				/^[0-9a-f-]{36}$/.test(id) &&
				subject === this.sink.subject &&
				Number.isSafeInteger(attempts) &&
				attempts >= 0 &&
				Number.isSafeInteger(elapsedMs) &&
				elapsedMs >= 0 &&
				(resolvedAt === undefined || Number.isSafeInteger(resolvedAt)),
			"parking.incident",
		);
		return Object.freeze({
			id,
			subject,
			route,
			position,
			attempts,
			elapsedMs,
			...(resolvedAt === undefined ? {} : { resolvedAt }),
		});
	}
	async inspect(source: ParkingPosition) {
		const key = sourceKey(source);
		const snap = await this.snapshot();
		const entry = snap.row.entries.find((e) => e.key === key);
		if (!entry) return undefined;
		return Object.freeze({
			route: source.route,
			position: source.position,
			attempts: entry.attempts,
			confirmed: entry.confirmed,
			deadline: entry.until,
			nextEligibleAt: entry.next,
			active: snap.row.active?.key === key,
			trialAuthorized: (entry.trial ?? 0) > snap.now,
			challengeExpiresAt: entry.challenge?.until,
		});
	}
	async authorizeTrial(source: ParkingPosition) {
		for (let tries = 1; ; tries++) {
			try {
				await this.challenge(source);
				return;
			} catch (error) {
				if (!conflict(error) || tries >= 3) throw error;
			}
		}
	}
	private async challenge(source: ParkingPosition) {
		const key = sourceKey(source);
		const snap = await this.snapshot();
		const entry = snap.row.entries.find((e) => e.key === key);
		requireMatch(
			entry !== undefined &&
				!entry.confirmed &&
				(entry.attempts >= this.member.parkingRetry.maxAttempts ||
					snap.now >= entry.until ||
					(snap.row.active?.key === key &&
						snap.now >= snap.row.active.expires)),
			"parking.recoveryEligibility",
		);
		const sink = await this.sinkInfo();
		// The server retains a replayable frame and a small ACL/fencing marker with subjects and headers.
		requireMatch(
			sink.config.max_bytes - sink.state.bytes >=
				entry.bytes + 2 * (Buffer.byteLength(this.sink.subject) + 512),
			"parking.recoveryHeadroom",
		);
		if (
			(entry.challenge?.until ?? 0) > snap.now ||
			(entry.trial ?? 0) > snap.now
		)
			return;
		entry.challenge = {
			nonce: randomUUID(),
			until: snap.now + this.member.parkingRetry.episodeTimeoutMs,
			after: snap.now,
		};
		await this.save(snap);
	}

	private async prove(snap: Snapshot, entry: Entry): Promise<boolean> {
		const proof = entry.challenge;
		if (!proof || proof.until <= snap.now || proof.after > snap.now)
			return false;
		const session = this.connected();
		const writer = parkingWriter(session);
		// Reserve the observation before issuing it. Other callers on an unchanged
		// denied path can repeat the operator request without multiplying probes.
		proof.after = snap.now + Math.min(5000, this.member.parkingRetry.initialMs);
		await this.save(snap);
		if (!(await canWriteParking(session, this.sink.subject, this.timeout)))
			return false;
		const sink = await this.sinkInfo();
		if (
			sink.config.max_bytes - sink.state.bytes <
			entry.bytes + 2 * (Buffer.byteLength(this.sink.subject) + 512)
		)
			return false;
		const latest = await this.snapshot();
		const fresh = latest.row.entries.find((e) => e.key === entry.key);
		if (
			!fresh ||
			fresh.confirmed ||
			fresh.challenge?.nonce !== proof.nonce ||
			fresh.challenge.until <= latest.now ||
			parkingWriter(this.connected()) !== writer
		)
			return false;
		fresh.trial = fresh.challenge.until;
		fresh.writer = writer;
		await this.save(latest);
		return true;
	}

	// Only native delivery replies for this registered route can be reused. A
	// domain/account prefix must also match the current delivery on this socket.
	private ackScope(reply: string, key: string) {
		const [route, position] = key.split("/");
		const receipt = this.topology.consumerReceipt(
			this.member,
			route === "replay" ? "replay" : undefined,
		);
		requireMatch(
			typeof reply === "string" &&
				reply.length > 0 &&
				reply.length <= 1024 &&
				!/[^!-~]/.test(reply),
			"parking.ackAddress",
		);
		const parts = reply.split("."),
			offset = parts.length === 9 ? 2 : 4;
		const nativeToken = (value: string) => /^[A-Za-z0-9_-]+$/.test(value);
		requireMatch(
			parts[0] === "$JS" &&
				parts[1] === "ACK" &&
				(offset === 2 ||
					((parts.length === 11 || parts.length === 12) &&
						nativeToken(parts[2]) &&
						nativeToken(parts[3]) &&
						(parts.length === 11 || nativeToken(parts[11])))) &&
				parts[offset] === receipt.stream.stream &&
				parts[offset + 1] === receipt.durable &&
				/^[1-9]\d{0,15}$/.test(parts[offset + 2]) &&
				parts[offset + 3] === position &&
				/^[1-9]\d{0,15}$/.test(parts[offset + 4]) &&
				/^[1-9]\d{0,19}$/.test(parts[offset + 5]) &&
				/^(0|[1-9]\d{0,15})$/.test(parts[offset + 6]),
			"parking.ackAddress",
		);
		return parts.slice(0, offset).join(".");
	}
	private async pruneConfirmed(
		snap: Snapshot,
		currentKey: string,
		currentReply: string | undefined,
		deadline: number,
	) {
		const initial = snap.row.entries.length;
		for (const route of ["live", "replay"] as const) {
			if (
				!snap.row.entries.some(
					(e) => e.confirmed && e.key.startsWith(route + "/"),
				)
			)
				continue;
			const native = await this.topology.inspectConsumer(
				this.connected().jsm,
				this.member,
				route === "replay" ? route : undefined,
			);
			snap.row.entries = snap.row.entries.filter(
				(e) =>
					!e.confirmed ||
					!e.key.startsWith(route + "/") ||
					Number(e.key.split("/")[1]) > native.ack_floor.stream_seq,
			);
		}
		if (initial !== snap.row.entries.length || !currentReply) return;
		const entry = snap.row.entries.find(
			(e) => e.confirmed && e.ackReply && e.parkedSequence,
		);
		if (!entry?.ackReply || !entry.parkedSequence) return;
		requireMatch(
			this.ackScope(entry.ackReply, entry.key) ===
				this.ackScope(currentReply, currentKey),
			"parking.ackScope",
		);
		const expected = this.decisionId(entry.key);
		requireMatch(entry.id === expected, "parking.decisionIdentity");
		await this.sinkInfo();
		const frame = await this.connected().jsm.streams.getMessage(
			this.sink.stream.name,
			{ seq: entry.parkedSequence },
		);
		requireMatch(
			frame?.seq === entry.parkedSequence &&
				frame.subject === this.sink.subject &&
				frame.header.values(decisionHeader).length === 1 &&
				frame.header.get(decisionHeader) === expected,
			"parking.confirmedSink",
		);
		const reply = entry.ackReply;
		const session = this.connected();
		await session.requests.control(async () => {
			this.connected();
			const remaining = Math.min(
				this.timeout,
				Math.floor(deadline - performance.now()),
			);
			if (remaining < 1) throw new PublishAdmissionError("deadline");
			const result = await session.nc.request(reply, "+ACK", {
				timeout: remaining,
			});
			requireMatch(
				!result.headers?.hasError &&
					result.data.length === 0 &&
					performance.now() < deadline,
				"parking.ackConfirmation",
			);
		});
		snap.row.entries = snap.row.entries.filter((e) => e !== entry);
	}
	private decisionId(key: string) {
		return createHash("sha256")
			.update(
				JSON.stringify([
					this.topology.manifest.generation,
					this.member.parking.key(),
					key,
				]),
			)
			.digest("hex");
	}

	private async claimSeat(
		key: string,
		reply: string | undefined,
	): Promise<ParkingSeat | undefined> {
		if (!this.seats) return undefined;
		return this.seats.take(
			this.connected().requests.connectedSocket(),
			this.member.execution.handlerDeadlineMs + this.timeout,
			async (token, requested) => {
				// A competing CAS advances the state even while plenty of seats remain.
				// Bound contention by the admitted handler budget instead of treating
				// three other writers as an exhausted durable parking budget.
				const deadline =
					performance.now() +
					Math.min(this.member.execution.handlerDeadlineMs / 2, this.timeout);
				const pressureUntil = Math.min(
					deadline,
					performance.now() + idleParkingGrantMs * 4,
				);
				for (let attempt = 1; performance.now() < deadline; attempt++) {
					const snap = await this.snapshot();
					snap.row.grants ??= [];
					const grants = snap.row.grants;
					const reserved = grants.reduce((n, g) => n + g.units, 0);
					if (
						snap.row.entries.length + reserved >=
						this.member.parkingRetry.maxPending
					)
						await this.pruneConfirmed(snap, key, reply, deadline);
					const available =
						this.member.parkingRetry.maxPending -
						snap.row.entries.length -
						reserved;
					const capacity = Math.min(requested, available);
					const pooled = available >= Math.max(4, 2 * capacity);
					const units = pooled ? capacity : Math.min(1, capacity);
					if (units < 1) {
						if (!reserved || performance.now() >= pressureUntil)
							return undefined;
						await delay(
							Math.min(
								idleParkingGrantMs / 4,
								Math.max(0, pressureUntil - performance.now()),
							),
						);
						continue;
					}
					const lease = this.topology.profile.ackWaitMs;
					grants.push({ token, units, until: snap.now + lease });
					const allocation = {
						units,
						expires: snap.readAt + lease,
						pooled,
						allocatedAt: snap.sequence + 1,
					};
					try {
						await this.save(snap, deadline);
						return { ...allocation, status: "confirmed" };
					} catch (error) {
						if (conflict(error)) {
							await waitForParkingContention(attempt, deadline);
							continue;
						}
						if (error instanceof PublishAdmissionError || refused(error))
							return undefined;
						// A positive reply may have been lost. Retire only this token on
						// its original socket once the allocation sequence is visible.
						return { ...allocation, status: "unknown" };
					}
				}
				return undefined;
			},
		);
	}

	private async begin(
		source: ParkingPosition,
		key: string,
		count: number,
		recheck = true,
	): ReturnType<DeliveryDisposition["begin"]> {
		if (count === 1) return "invoke";
		const snap = await this.snapshot();
		const entry = snap.row.entries.find((e) => e.key === key);
		if (!entry) return "invoke";

		if (entry.confirmed) return "settle";
		if (snap.row.active && recheck && (await this.resolveActive(snap)))
			return this.begin(source, key, count, false);
		if (
			(entry.trial ?? 0) > snap.now &&
			entry.writer === parkingWriter(this.connected())
		)
			return "resume-parking";
		if (await this.prove(snap, entry)) return "resume-parking";
		if (
			(snap.now >= entry.until ||
				entry.attempts >= this.member.parkingRetry.maxAttempts) &&
			(!snap.row.incident || snap.row.incident.resolvedAt !== undefined)
		) {
			const incident = {
				id: randomUUID(),
				subject: this.sink.subject,
				route: source.route,
				position: source.position,
				attempts: entry.attempts,
				elapsedMs: snap.now - entry.started,
			};
			snap.row.incident = incident;
			await this.save(snap);
			this.report?.(incident);
		}
		if (
			(snap.row.active?.key === key && snap.now < snap.row.active.expires) ||
			snap.now < entry.next ||
			snap.now >= entry.until ||
			entry.attempts >= this.member.parkingRetry.maxAttempts
		)
			return "held";
		return "resume-parking";
	}
	private async record(
		key: string,
		body: Uint8Array,
		destination: Topic,
		frame: Uint8Array,
		reply: string | undefined,
		deadline: number,
		seat?: ParkingSeat,
	) {
		if (!this.member.parking.equals(destination))
			throw new PublishOutcomeError(
				"refused",
				new Error("incorrect parking member"),
			);
		let snap = await this.snapshot();
		while (seat && snap.sequence < seat.allocatedAt) {
			if (performance.now() >= seat.expires)
				throw new PublishAdmissionError("reservation");
			await delay(4);
			snap = await this.snapshot();
		}
		let entry = snap.row.entries.find((e) => e.key === key);
		if (!entry) {
			const grants = snap.row.grants ?? [];
			if (seat) {
				const grant = grants.find((g) => g.token === seat.grant);
				if (
					!grant ||
					seat.expires <= performance.now() ||
					grant.until <= snap.now ||
					grant.units < 1
				)
					throw new PublishAdmissionError("reservation");
				grant.units--;
				snap.row.grants = grants.filter((g) => g.units > 0);
			}
			const reserved = grants.reduce((n, g) => n + g.units, 0);
			if (
				snap.row.entries.length + reserved >=
				this.member.parkingRetry.maxPending
			) {
				await this.pruneConfirmed(snap, key, reply, deadline);
				if (
					snap.row.entries.length + reserved >=
					this.member.parkingRetry.maxPending
				)
					throw new PublishAdmissionError("capacity");
			}
			const original =
				body.length > 0 &&
				frame.length >= body.length &&
				Buffer.from(frame.subarray(frame.length - body.length)).equals(body);
			requireMatch(reply !== undefined, "parking.nativeDelivery");
			this.ackScope(reply, key);
			entry = {
				key,
				id: this.decisionId(key),
				ackReply: reply,
				original,
				bytes: frame.byteLength,
				bodyHash: createHash("sha256").update(body).digest("hex"),
				prefix: Buffer.from(
					original ? frame.subarray(0, frame.length - body.length) : frame,
				).toString("base64"),
				started: snap.now,
				until: snap.now + this.member.parkingRetry.episodeTimeoutMs,
				next: snap.now,
				attempts: 0,
				confirmed: false,
			};
			snap.row.entries.push(entry);
			await this.save(snap, deadline);
			return true;
		}
		return false;
	}
	private async submit(key: string, body: Uint8Array) {
		const deadline = performance.now() + this.timeout;
		for (let attempt = 1; ; attempt++) {
			try {
				return await this.submitOnce(key, body, deadline);
			} catch (cause) {
				if (
					(!conflict(cause) && !(cause instanceof ParkingWriterBusy)) ||
					performance.now() >= deadline
				)
					throw cause;
				await waitForParkingContention(attempt, deadline);
			}
		}
	}
	private async submitOnce(
		key: string,
		body: Uint8Array,
		until: number,
		recheck = true,
	): Promise<void> {
		const snap = await this.snapshot();
		const entry = snap.row.entries.find((e) => e.key === key);
		requireMatch(entry !== undefined, "parking.decision");
		if (entry.confirmed) return;
		const policy = this.member.parkingRetry;
		const trial =
			(entry.trial ?? 0) > snap.now &&
			entry.writer === parkingWriter(this.connected());
		if (!trial && recheck && (await this.prove(snap, entry)))
			return this.submitOnce(key, body, until, false);
		if (snap.row.active) {
			if (recheck && (await this.resolveActive(snap)))
				return this.submitOnce(key, body, until, false);
			if (snap.row.active.key !== key) throw new ParkingWriterBusy();
			if (snap.now < snap.row.active.expires)
				throw new PublishAdmissionError("capacity");
		}
		if (
			!trial &&
			(snap.now < entry.next ||
				snap.now >= entry.until ||
				entry.attempts >= policy.maxAttempts)
		)
			throw new PublishAdmissionError("capacity");
		const sink = await this.sinkInfo();
		const fenceRequired = trial || snap.row.active !== undefined;
		let base = snap.row.active?.base ?? sink.state.last_seq;
		const token = randomUUID();
		const expires = Math.min(
			trial ? (entry.trial ?? entry.until) : entry.until,
			snap.now + this.timeout,
		);
		const deadline = Math.min(until, snap.readAt + expires - snap.now);
		delete entry.trial;
		delete entry.writer;
		delete entry.challenge;
		snap.row.active = { key, token, base, expires };
		entry.attempts++;
		entry.next = snap.now + this.retryDelay.delay("parking", entry.attempts);
		await this.save(snap, deadline);
		try {
			if (fenceRequired) {
				// The original runtime credential proves authority. If a replica resolves this
				// marker first, this writer loses its control CAS and cannot send the body.
				await this.send(
					new Uint8Array(),
					parkingFenceHeader,
					token,
					base,
					deadline,
				);
				const fence = await this.snapshot();
				if (fence.row.active?.token !== token)
					throw new PublishAdmissionError("reservation");
				fence.row.active.base = ++base;
				await this.save(fence);
			}
			const frame = Buffer.from(entry.prefix, "base64");
			const payload = entry.original ? Buffer.concat([frame, body]) : frame;
			requireMatch(
				payload.byteLength === entry.bytes &&
					createHash("sha256").update(body).digest("hex") === entry.bodyHash,
				"parking.original",
			);
			await this.send(payload, decisionHeader, entry.id, base, deadline);
		} catch (cause) {
			if (conflict(cause)) {
				// A predecessor may have won at the very sequence our fence expected.
				// Reconcile the actual message before admitting another attempt.
				const latest = await this.snapshot();
				if (latest.row.active?.token === token)
					await this.resolveActive(latest);
			} else if (refused(cause)) await this.commit(key, token, base, false);
			throw new PublishOutcomeError(
				refused(cause) ? "rejected" : "unknown",
				cause,
			);
		}
		try {
			if (!(await this.commit(key, token, base, true)))
				throw new Error("parking reservation superseded");
		} catch (cause) {
			throw new PublishOutcomeError("unknown", cause);
		}
	}
	async returnGrants(returns: readonly ParkingReturn[], deadline: number) {
		const snap = await this.snapshot();
		let changed = false;
		for (const { token, through, allocatedAt } of returns) {
			if (snap.sequence < allocatedAt)
				throw new PublishAdmissionError("reservation");
			const grant = snap.row.grants?.find((g) => g.token === token);
			if (!grant) continue;
			const delta = through - (grant.returned ?? 0);
			if (delta <= 0) continue;
			requireMatch(grant.units >= delta, "parking.grant");
			grant.units -= delta;
			grant.returned = through;
			changed = true;
		}
		if (changed) {
			snap.row.grants = snap.row.grants?.filter((g) => g.units > 0);
			await this.save(snap, deadline);
		}
	}

	private async forget(key: string) {
		const snap = await this.snapshot();
		const remaining = snap.row.entries.filter(
			(e) => e.key !== key || !e.confirmed,
		);
		if (remaining.length === snap.row.entries.length) return;
		snap.row.entries = remaining;
		await this.save(snap);
	}

	delivery(
		source: ParkingPosition,
		body: Uint8Array,
		count: number,
		reply: string | undefined,
	) {
		const key = sourceKey(source);
		let ownsDecision = false;
		let seat: ParkingSeat | undefined;
		const freeSeat = () => seat && this.seats?.release(seat);
		const submit = async () => {
			try {
				await this.submit(key, body);
			} catch (cause) {
				throw new RetainedParkingError(cause);
			}
		};
		return {
			begin: async () => {
				this.connected();
				if (seat && (seat.released || seat.expires <= performance.now()))
					return "held" as const;
				const action = await this.begin(source, key, count);
				if (action === "invoke" && this.seats) {
					seat ??= await this.claimSeat(key, reply);
					if (!seat) return "held" as const;
				}
				ownsDecision = action !== "invoke";
				return action;
			},
			resumeParking: submit,
			park: async (destination: Topic, frame: Uint8Array) => {
				validateTopicFrame(destination, frame);
				const snapshot = Uint8Array.from(frame);
				const deadline = seat?.expires ?? performance.now() + this.timeout;
				const record = async () => {
					for (let attempt = 1; ; attempt++) {
						try {
							return await this.record(
								key,
								body,
								destination,
								snapshot,
								reply,
								deadline,
								seat,
							);
						} catch (cause) {
							if (!conflict(cause) || performance.now() >= deadline)
								throw cause;
							await waitForParkingContention(attempt, deadline);
						}
					}
				};
				if (seat && this.seats) await this.seats.convert(seat, record);
				else await record();
				ownsDecision = true;
				await submit();
			},
			release: async () => {
				await freeSeat();
			},
			forget: async () => {
				await freeSeat();
				if (ownsDecision) await this.forget(key);
			},
		};
	}
}
