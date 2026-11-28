import { createHash } from "node:crypto";
import { RESP_TYPES, WatchError } from "redis";
import type { RedisParkingIncident } from "./broker-probe";
import type { ReadClient, WriteClient } from "./clients";
import type { RedisAdminClient } from "./redis-admin-session";
import { RedisCommandLane } from "./redis-command-lane";
import { RedisCommandRefused } from "./redis-command-refused";
import {
	drift,
	type RedisTopologyClient,
	streamId,
} from "./redis-registration";

export interface ParkingRow {
	slot: number;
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
	key: string,
	op: string,
): Promise<ParkingRecord | undefined> {
	const raw = await client.sendCommand([
		"HMGET",
		key,
		`m:${op}`,
		`v:${op}`,
		`o:${op}`,
	]);
	return parseParkingRow(raw);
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
	key: string,
	revision: string,
	limit: number,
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
	const rows = await client.sendCommand([
		"XPENDING",
		source.stream,
		source.group,
		source.id,
		source.id,
		"1",
	]);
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
export async function refuseParkingSlot(
	client: Pick<RedisAdminClient, "multi">,
): Promise<never> {
	// Separate reads can straddle a legitimate slot retirement. Redis aborts
	// this empty EXEC if the watched evidence changed. Only a stable mismatch
	// establishes that the durable ownership records disagree.
	await client.multi().exec();
	throw drift("parking slot ownership");
}
export async function retirementFields(
	client: Pick<RedisAdminClient, "sendCommand" | "multi">,
	key: string,
	revision: string,
	limit: number,
	op: string,
	row: ParkingRow,
	observed?: { slot: number | undefined; occupant: string | null },
): Promise<string[]> {
	if (row.slot >= limit || (observed && observed.slot !== row.slot))
		return refuseParkingSlot(client);
	const occupant = observed
		? observed.occupant
		: await client.sendCommand(["HGET", key, `s:${row.slot}`]);
	if (occupant === null || String(occupant) !== op)
		return refuseParkingSlot(client);
	const fields = [
		"HDEL",
		key,
		`s:${row.slot}`,
		`m:${op}`,
		`v:${op}`,
		`b:${op}`,
		`c:${op}`,
		`o:${op}`,
	];
	if (row.position) {
		const incident = await getIncident(client, key, revision, limit, op);
		if (incident?.status === "resolved") fields.push("incident-open");
	}
	return fields;
}
export async function execNative(
	client: WriteClient,
	commands: NativeCommand[],
): Promise<unknown[]> {
	const multi = client.multi();
	for (const command of commands) multi.addCommand(command);
	return multi.exec();
}

// Only one WATCH sequence owns a physical writer at a time. Other commands do
// not consume its WATCH. The lane's existing count/byte/deadline bounds remain
// in force while a sequence waits; its abort signal fences every subsequent SDK call.
const queues = new WeakMap<RedisCommandLane, Promise<void>>();
export function transaction<T>(
	lane: RedisCommandLane,
	deadline: number,
	watch: string[],
	work: (c: WriteClient) => Promise<T>,
	release?: () => void,
): Promise<T> {
	return watchedTransaction(
		lane,
		deadline,
		watch,
		() => Promise.resolve(),
		work,
		release,
	);
}
export function watchedTransaction<Read, T>(
	lane: RedisCommandLane,
	deadline: number,
	watch: string[],
	read: (client: WriteClient) => Promise<Read>,
	work: (client: WriteClient, state: Read) => Promise<T>,
	release?: () => void,
): Promise<T> {
	return lane.execute(
		deadline,
		async (c) => {
			const before = queues.get(lane) ?? Promise.resolve(),
				turn = Promise.withResolvers<void>();
			queues.set(lane, turn.promise);
			const physical = lane.registration.current();
			function check() {
				if (
					!physical ||
					physical !== lane.registration.current() ||
					performance.now() >= deadline
				)
					throw new RedisCommandRefused("Parking transaction expired");
			}
			try {
				await before;
				for (;;) {
					check();
					let completed = false;
					try {
						// The socket receives WATCH before the read pipeline. No mutation is
						// submitted until both the watch and its preconditions have replied.
						const [, state] = await Promise.all([c.watch(watch), read(c)]);
						check();
						const result = await work(c, state);
						completed = true;
						return result;
					} catch (e) {
						if (!(e instanceof WatchError)) throw e;
					} finally {
						if (
							(!completed || c.isWatching) &&
							physical === lane.registration.current()
						)
							await c.unwatch();
					}
				}
			} finally {
				turn.resolve();
				if (queues.get(lane) === turn.promise) queues.delete(lane);
			}
		},
		release,
	);
}

export async function getIncident(
	client: RedisTopologyClient,
	key: string,
	revision: string,
	limit: number,
	retiring?: string,
): Promise<RedisParkingIncident | undefined> {
	const slots = await parkingSlots(client, key, revision, limit);
	const active = slots.filter((s): s is string => s !== null && s !== retiring);
	const fields = active.flatMap((op) => [`m:${op}`, `v:${op}`, `o:${op}`]);
	const reply = await client.sendCommand([
		"HMGET",
		key,
		"incident",
		"sink",
		"incident-open",
		...fields,
	]);
	if (!Array.isArray(reply) || reply.length !== 3 + fields.length)
		throw drift("parking incident rows");
	const [raw, sink, open] = reply;
	const existing =
		raw === null
			? undefined
			: (JSON.parse(String(raw)) as RedisParkingIncident);
	const t = redisNow(await client.sendCommand(["TIME"]));
	const rows = active.map((op, index) => ({
		op,
		record: parseParkingRow(reply.slice(3 + 3 * index, 6 + 3 * index)),
	}));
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
	key: string,
	sink: string,
	op: string,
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
	await client.watch([key, sink]);
	try {
		const current = await getParkingRow(client, key, op);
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
			key,
			`b:${op}`,
		]);
		if (!body || !matchesParkingFrame(matches[0][1], body, op)) return current;
		const confirmed = {
			...current.row,
			position: row.target,
			issue: "confirmed" as const,
		};
		check();
		await client.multi().hSet(key, `m:${op}`, JSON.stringify(confirmed)).exec();
		return { row: confirmed, invokable: false };
	} finally {
		await client.unwatch();
	}
}
