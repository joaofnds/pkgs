import { createHash, randomUUID } from "node:crypto";
import { ConsumerBindingError } from "@joaofnds/flume";
import { ErrorReply, RESP_TYPES, WatchError } from "redis";
import type { RedisParkingIncident } from "./broker-probe";
import type { ReadClient, WriteClient } from "./clients";
import type { RedisAdminClient } from "./redis-admin-session";
import { RedisCommandLane } from "./redis-command-lane";
import { RedisCommandRefused } from "./redis-command-refused";
import {
	type ParkingDirectory,
	parkingRecordKey,
	parkingStripeKey,
} from "./redis-parking-keys";
import { RedisParkingRowError } from "./redis-parking-row-error";
import {
	drift,
	type RedisTopologyClient,
	streamId,
} from "./redis-registration";

export interface ParkingRow {
	slot: number;
	sourceHash: string;
	originalCount: number;
	attempts: number;
	totalAttempts: number;
	episode: number;
	limit: number;
	next: number;
	last: number;
	ends?: number;
	untilMs?: number;
	token?: string | null;
	principal?: string;
	issue?:
		"unknown" | "permission" | "missing" | "capacity" | "refused" | "confirmed";
	position?: string;
	target?: string;
	incident?: string;
	trial?: boolean;
	template?: boolean;
}
export type NativeCommand = (string | Buffer)[];
export interface ParkingSource {
	route: "live" | "replay";
	stream: string;
	group: string;
	id: string;
	consumer: string;
	count: number;
	body: Uint8Array;
	format?: "native-body" | "redis-fields";
	replayId?: string;
}
export function slotFields(n: number) {
	return Array.from({ length: n }, (_, i) => `s:${i}`);
}
export function redisNow(t: unknown) {
	if (!Array.isArray(t) || t.length !== 2) throw drift("Redis time");
	return Number(t[0]) * 1000 + Math.floor(Number(t[1]) / 1000);
}
export interface ParkingRecord {
	row: ParkingRow;
	invokable: boolean;
}
export async function getParkingRow(
	client: RedisTopologyClient,
	records: Pick<ParkingDirectory, "state" | "revision">,
	op: string,
	slot: number,
): Promise<ParkingRecord | undefined> {
	const saved = await readParkingSlot(client, records, slot);
	return saved?.op === op ? saved.record : undefined;
}

export async function readParkingSlot(
	client: RedisTopologyClient,
	{ state, revision }: Pick<ParkingDirectory, "state" | "revision">,
	slot: number,
) {
	let raw: unknown;
	try {
		raw = await client.sendCommand([
			"HMGET",
			parkingRecordKey(state, slot),
			"revision",
			"op",
			"m",
			"v",
			"o",
		]);
	} catch (cause) {
		if (cause instanceof ErrorReply && cause.message.startsWith("WRONGTYPE"))
			throw new RedisParkingRowError(slot);
		throw cause;
	}
	if (!Array.isArray(raw) || raw.length !== 5 || String(raw[0]) !== revision)
		throw new RedisParkingRowError(slot);
	if (raw[1] === null) {
		if (raw.slice(2).some((v) => v !== null))
			throw new RedisParkingRowError(slot);
		return;
	}
	const op = String(raw[1]);
	if (!/^(?:live|replay):[0-9]+-[0-9]+$/.test(op))
		throw new RedisParkingRowError(slot);
	try {
		const record = parseParkingRow(raw.slice(2));
		if (!record || record.row.slot !== slot)
			throw new RedisParkingRowError(slot);
		return { op, record };
	} catch (cause) {
		if (cause instanceof ConsumerBindingError)
			throw new RedisParkingRowError(slot);
		throw cause;
	}
}

function whole(
	value: unknown,
	min: number,
	max = Number.MAX_SAFE_INTEGER,
): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= min &&
		value <= max
	);
}
const issues = new Set<unknown>([
	"unknown",
	"permission",
	"missing",
	"capacity",
	"refused",
	"confirmed",
]);
function decodeParkingRow(raw: unknown): ParkingRow {
	let row: Partial<ParkingRow> | null;
	try {
		row = JSON.parse(String(raw));
	} catch {
		throw drift("parking row");
	}
	if (
		!row ||
		typeof row !== "object" ||
		!whole(row.slot, 0, 63) ||
		typeof row.sourceHash !== "string" ||
		!/^[a-f0-9]{64}$/.test(row.sourceHash) ||
		!whole(row.originalCount, 1) ||
		!whole(row.limit, 1, 8) ||
		!whole(row.attempts, 0, row.limit) ||
		!whole(row.totalAttempts, row.attempts) ||
		!whole(row.episode, 1) ||
		!whole(row.last, 0) ||
		!whole(row.next, 0) ||
		(row.ends !== undefined && !whole(row.ends, 0)) ||
		(row.untilMs !== undefined && !whole(row.untilMs, 0)) ||
		(row.issue !== undefined && !issues.has(row.issue)) ||
		(row.token != null && (typeof row.token !== "string" || !row.token)) ||
		(row.principal !== undefined && typeof row.principal !== "string") ||
		(row.incident !== undefined && typeof row.incident !== "string") ||
		(row.template !== undefined && typeof row.template !== "boolean") ||
		(row.trial !== undefined && typeof row.trial !== "boolean") ||
		(row.position !== undefined) !== (row.issue === "confirmed") ||
		(row.position !== undefined && row.position !== row.target)
	)
		throw drift("parking row");
	if (row.target !== undefined) streamId(row.target);
	return row as ParkingRow;
}
function parseParkingRow(raw: unknown): ParkingRecord | undefined {
	if (!Array.isArray(raw) || raw.length !== 3) throw drift("parking row");
	if (raw[0] === null) {
		if (raw[1] !== null || raw[2] !== null) throw drift("parking row");
		return;
	}
	const row = decodeParkingRow(raw[0]);
	if (row.token && row.issue === "unknown" && raw[2] === null) {
		row.issue = "capacity";
	}
	return { row, invokable: raw[1] !== null };
}
export async function parkingSlots(
	client: RedisTopologyClient,
	{ state: key, revision, limit }: ParkingDirectory,
) {
	const raw = await client.sendCommand([
		"HMGET",
		key,
		"revision",
		"maxPending",
		...slotFields(limit),
	]);
	if (
		!Array.isArray(raw) ||
		String(raw[0]) !== revision ||
		String(raw[1]) !== String(limit) ||
		raw.length !== limit + 2
	)
		throw new RedisCommandRefused("Parking capacity unavailable");
	return raw
		.slice(2)
		.map((v): string | null => (v === null ? null : String(v)));
}
export function expired(row: ParkingRow, t: number) {
	return row.attempts >= row.limit || (row.ends !== undefined && t >= row.ends);
}
export async function owned(
	client: RedisTopologyClient,
	source: ParkingSource,
	leaseMs: number,
) {
	const rows = await client.sendCommand(pendingOwnerCommand(source));
	return remainingSourceLease(rows, source, leaseMs);
}
export function pendingOwnerCommand(source: ParkingSource) {
	return ["XPENDING", source.stream, source.group, source.id, source.id, "1"];
}
export function remainingSourceLease(
	rows: unknown,
	source: ParkingSource,
	leaseMs: number,
) {
	if (
		!Array.isArray(rows) ||
		!Array.isArray(rows[0]) ||
		String(rows[0][1]) !== source.consumer ||
		Number(rows[0][3]) !== source.count ||
		Number(rows[0][2]) >= leaseMs
	)
		throw new RedisCommandRefused("Parking source ownership changed");
	return leaseMs - Number(rows[0][2]);
}
export async function getBinary(
	client: WriteClient,
	key: string,
	field: string,
) {
	return client
		.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
		.sendCommand<Buffer | null>(["HGET", key, field]);
}
export async function parkingRecordMissing(
	client: ReadClient,
	records: Pick<ParkingDirectory, "state" | "revision">,
	op: string,
	slot: number,
): Promise<boolean> {
	const key = records.state;
	await client.watch([key, parkingRecordKey(key, slot)]);
	try {
		const [occupant, record] = await Promise.all([
			client.hGet(key, `s:${slot}`),
			getParkingRow(client, records, op, slot),
		]);
		if (record || occupant === null || String(occupant) !== op) return false;

		// The two reads can straddle an acknowledgement's slot retirement.
		// Without this watched EXEC, that retirement reports a healthy slot as
		// damaged.
		await client.multi().exec();
		return true;
	} catch (e) {
		if (e instanceof WatchError) return false;
		throw e;
	} finally {
		await client.unwatch();
	}
}
export async function refuseParkingSlot(
	client: Pick<RedisAdminClient, "multi">,
): Promise<never> {
	// Separate reads can straddle a legitimate slot retirement. Redis aborts
	// this empty EXEC if the watched evidence changed. Only a stable mismatch
	// establishes that the durable ownership records disagree.
	await client.multi().exec();
	throw drift("parking slot ownership");
}
export async function retirementCommands(
	client: Pick<RedisAdminClient, "sendCommand" | "multi">,
	directory: ParkingDirectory,
	op: string,
	row: ParkingRow,
	observed?: {
		slot: number | undefined;
		occupant: string | null;
		record: ParkingRecord;
	},
): Promise<string[][]> {
	const { state: key, limit } = directory;
	if (row.slot >= limit || (observed && observed.slot !== row.slot))
		return refuseParkingSlot(client);
	const { occupant, record } =
		observed ?? (await observeParkingSlot(client, directory, op, row.slot));
	if (!record || occupant === null || occupant !== op)
		return refuseParkingSlot(client);
	const clear = ["HDEL", key, `s:${row.slot}`];
	if (row.position) {
		const incident = await getIncident(client, directory, op);
		if (incident?.status === "resolved") clear.push("incident-open");
	}
	return [
		clear,
		["HDEL", parkingRecordKey(key, row.slot), "op", "m", "v", "b", "c", "o"],
		["SET", parkingStripeKey(directory, op), randomUUID()],
	];
}
async function observeParkingSlot(
	client: RedisTopologyClient,
	directory: ParkingDirectory,
	op: string,
	slot: number,
) {
	const [occupant, record] = await Promise.all([
		client.sendCommand(["HGET", directory.state, `s:${slot}`]),
		getParkingRow(client, directory, op, slot),
	]);
	return { occupant: occupant === null ? null : String(occupant), record };
}
async function execNative(
	client: WriteClient,
	commands: NativeCommand[],
): Promise<unknown[]> {
	const multi = client.multi();
	for (const command of commands) multi.addCommand(command);
	return multi.exec();
}

export type NativeCommit = (commands: NativeCommand[]) => Promise<unknown[]>;

// Only one WATCH sequence owns a physical writer between its WATCH and its
// EXEC. Other commands do not consume its WATCH. The lane's existing
// count/byte/deadline bounds remain in force while a sequence waits; its abort
// signal fences every subsequent SDK call.
const queues = new WeakMap<RedisCommandLane, Promise<void>>();
export function transaction<T>(
	lane: RedisCommandLane,
	deadline: number,
	watch: string[],
	work: (c: WriteClient, commit: NativeCommit) => Promise<T>,
	release?: () => void,
): Promise<T> {
	return watchedTransaction(
		lane,
		deadline,
		watch,
		() => Promise.resolve(),
		(c, _state, commit) => work(c, commit),
		release,
	);
}
export async function watchedTransaction<Read, T>(
	lane: RedisCommandLane,
	deadline: number,
	watch: string[],
	read: (client: WriteClient) => Promise<Read>,
	work: (client: WriteClient, state: Read, commit: NativeCommit) => Promise<T>,
	release?: () => void,
): Promise<T> {
	const outcome = await lane.execute<
		{ value: T } | { evidence: ConsumerBindingError }
	>(
		deadline,
		async (c) => {
			const physical = lane.registration.current();
			function check() {
				if (
					!physical ||
					physical !== lane.registration.current() ||
					performance.now() >= deadline
				)
					throw new RedisCommandRefused("Parking transaction expired");
			}
			for (;;) {
				const turn = enterQueue(lane);
				let sent = false;
				// node-redis queues MULTI, the commands and EXEC synchronously inside
				// exec() and clears its WATCH bookkeeping there, so the next
				// sequence's WATCH reaches Redis after this EXEC.
				const commit: NativeCommit = (commands) => {
					if (sent)
						return Promise.reject(
							new RedisCommandRefused("Parking transaction already sent"),
						);
					const reply = execNative(c, commands);
					sent = true;
					turn.handoff();
					return reply;
				};
				try {
					await turn.before;
					let completed = false;
					try {
						check();
						// The socket receives WATCH before the read pipeline. No mutation is
						// submitted until both the watch and its preconditions have replied.
						const [, state] = await Promise.all([c.watch(watch), read(c)]);
						check();
						const value = await work(c, state, commit);
						completed = true;
						return { value };
					} catch (e) {
						// A checked native reply can establish corrupt per-source evidence.
						// Propagate it after UNWATCH without retiring the verified socket used by
						// independent deliveries. Transport and cleanup errors still retire it.
						if (e instanceof ConsumerBindingError) return { evidence: e };
						if (!(e instanceof WatchError)) throw e;
					} finally {
						// Once EXEC is sent the writer may already carry the next
						// sequence's WATCH, which an UNWATCH here would discard.
						if (
							!sent &&
							(!completed || c.isWatching) &&
							physical === lane.registration.current()
						)
							await c.unwatch();
					}
				} finally {
					turn.handoff();
				}
			}
		},
		release,
	);
	if ("evidence" in outcome) throw outcome.evidence;
	return outcome.value;
}
function enterQueue(lane: RedisCommandLane) {
	const before = queues.get(lane) ?? Promise.resolve(),
		turn = Promise.withResolvers<void>();
	queues.set(lane, turn.promise);
	return {
		before,
		handoff() {
			turn.resolve();
			if (queues.get(lane) === turn.promise) queues.delete(lane);
		},
	};
}

export async function getIncident(
	client: RedisTopologyClient,
	directory: ParkingDirectory,
	retiring?: string,
): Promise<RedisParkingIncident | undefined> {
	const key = directory.state;
	const slots = await parkingSlots(client, directory);
	const reply = await client.sendCommand([
		"HMGET",
		key,
		"incident",
		"sink",
		"incident-open",
	]);
	if (!Array.isArray(reply) || reply.length !== 3)
		throw drift("parking incident authority");
	const [raw, sink, open] = reply;
	const existing =
		raw === null
			? undefined
			: (JSON.parse(String(raw)) as RedisParkingIncident);
	const t = redisNow(await client.sendCommand(["TIME"]));
	const rows: { op: string; record: ParkingRecord | undefined }[] = [];
	for (const [slot, op] of slots.entries()) {
		if (!op || op === retiring) continue;
		let record: ParkingRecord | undefined;
		try {
			record = await getParkingRow(client, directory, op, slot);
		} catch (e) {
			if (!(e instanceof RedisParkingRowError)) throw e;
		}
		rows.push({ op, record });
	}
	const terminal = rows.find(
		({ record }) =>
			record &&
			!record.invokable &&
			!record.row.position &&
			expired(record.row, t) &&
			(record.row.issue !== "unknown" || t >= (record.row.untilMs ?? 0)),
	);
	if (
		existing?.status === "open" &&
		String(open) === existing.id &&
		(terminal ||
			rows.some(
				({ op, record }) =>
					op === existing.operation || record?.row.incident === existing.id,
			))
	)
		return existing;
	if (terminal?.record) {
		const { row } = terminal.record;
		return {
			id: createHash("sha256")
				.update(JSON.stringify([key, terminal.op, row.token, row.episode]))
				.digest("hex"),
			level: "error",
			status: "open",
			openedAt: row.last,
			operation: terminal.op,
			issue: row.issue ?? "unknown",
			sink: String(sink),
		};
	}
	if (existing?.status === "open")
		return { ...existing, status: "resolved", resolvedAt: t };
	return existing;
}

export function matchesParkingFrame(
	fields: Buffer[],
	body: Buffer,
	operation: string,
) {
	return (
		fields.length === 4 &&
		String(fields[0]) === "payload" &&
		fields[1].equals(body) &&
		String(fields[2]) === "flume-park-source" &&
		String(fields[3]) === operation
	);
}

// A worker may die after XADD takes effect and before its receipt reaches
// the authority hash. The explicit ID, source and full bytes prove that result.
export async function reconcileParkingReceipt(
	client: ReadClient,
	{
		key,
		sink,
		op,
		revision,
	}: { key: string; sink: string; op: string; revision: string },
	record: ParkingRecord,
	t: number,
	check: () => void,
) {
	const { row } = record;
	if (
		record.invokable ||
		row.position ||
		row.issue !== "unknown" ||
		!row.target ||
		t < (row.untilMs ?? 0)
	)
		return record;
	const slotKey = parkingRecordKey(key, row.slot);
	await client.watch([key, slotKey, sink]);
	try {
		const current = await getParkingRow(
			client,
			{ state: key, revision },
			op,
			row.slot,
		);
		if (
			!current ||
			current.row.token !== row.token ||
			current.row.target !== row.target
		)
			return current;
		const matches = await client.sendCommand<[Buffer, Buffer[]][]>([
			"XRANGE",
			sink,
			row.target,
			row.target,
		]);
		if (!matches.length) return current;
		const body = await client.sendCommand<Buffer | null>([
			"HGET",
			slotKey,
			"b",
		]);
		if (!body || !matchesParkingFrame(matches[0][1], body, op)) return current;
		const confirmed = {
			...current.row,
			position: row.target,
			issue: "confirmed" as const,
		};
		check();
		await client.multi().hSet(slotKey, "m", JSON.stringify(confirmed)).exec();
		return { row: confirmed, invokable: false };
	} finally {
		await client.unwatch();
	}
}
