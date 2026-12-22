import {
	Bytes,
	InvalidDeadLetterError,
	ParkedEntry,
	ParkingPage,
	ParkingStore,
	RedriveOutcome,
	RedriveRules,
	SubscriptionAddress,
	TopologyLostError,
	TopologyReadRefusedError,
	unlistedPosition,
	untilAborted,
} from "@joaofnds/flume";
import { RESP_TYPES, WatchError } from "redis";
import { readStoredEntry } from "./read-stored-entry";
import {
	isErrorCode,
	RedisConnection,
	refusedForMemory,
} from "./redis-connection";
import {
	DEAD_LETTER_FIELD,
	ENVELOPE_FIELD,
	MARK_TTL_MS,
	parkingStreamKey,
	redriveStreamKey,
	subscriptionEntryKey,
	topicEntryKey,
	unparkMarkKey,
} from "./redis-keys";
import { RedisTransactions } from "./redis-transactions";
import { UnexpectedRedisTypeError } from "./unexpected-redis-type-error";

const BINARY_REPLIES = { [RESP_TYPES.BLOB_STRING]: Buffer };
const STREAM_ID = /^(0|[1-9][0-9]*)-(0|[1-9][0-9]*)$/;
const MAX_ID_PART = 2n ** 64n - 1n;
const LAST_STREAM_ID = `${MAX_ID_PART}-${MAX_ID_PART}`;

interface Move {
	readonly position: string;
	readonly envelope: Bytes;
}

export class RedisParkingStore implements ParkingStore {
	constructor(
		private readonly control: RedisConnection,
		private readonly transactions: RedisTransactions,
	) {}

	async list(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<readonly ParkedEntry[]> {
		if (!this.control.isReady)
			throw new TopologyReadRefusedError("disconnected");
		if (page.after !== undefined) requireStreamId(page.after);

		return untilAborted(readPage(this.control, subscription, page), signal);
	}

	async redrive(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		rules: RedriveRules,
		signal: AbortSignal,
	): Promise<RedriveOutcome> {
		if (!this.transactions.isReady)
			throw new TopologyReadRefusedError("disconnected");
		if (page.after !== undefined) requireStreamId(page.after);

		// Only another removal from the parking or a write to a record entry
		// aborts an attempt, so each retry follows work that committed.
		for (;;) {
			try {
				return await this.transactions.run(
					(connection) => redriveOnce(connection, subscription, page, rules),
					signal,
				);
			} catch (cause) {
				if (!(cause instanceof WatchError)) throw cause;
			}
		}
	}
}

async function redriveOnce(
	connection: RedisConnection,
	subscription: SubscriptionAddress,
	page: ParkingPage,
	rules: RedriveRules,
): Promise<RedriveOutcome> {
	const parking = parkingStreamKey(subscription);
	const redrive = redriveStreamKey(subscription);
	const topicEntry = topicEntryKey(subscription.topic);
	const subscriptionEntry = subscriptionEntryKey(subscription);
	const mark = unparkMarkKey(subscription);
	await connection.watch([mark, topicEntry, subscriptionEntry]);

	rules.admit({
		topic: await readStoredEntry(connection, topicEntry),
		subscription: await readStoredEntry(connection, subscriptionEntry),
	});

	const entries = await readPage(connection, subscription, page);
	const last = entries.at(-1)?.position;
	const moves: Move[] = [];
	const skipped: ParkedEntry[] = [];
	for (const entry of entries) {
		const choice = rules.choose(entry);
		if (choice.kind === "move")
			moves.push({ position: entry.position, envelope: choice.envelope });
		else skipped.push(entry);
	}
	if (moves.length === 0) return { moved: 0, skipped, last };

	// MULTI does not roll back: an XADD failing on a key of another type would
	// still let the XDEL drop the batch from the parking.
	const type = await connection.type(redrive);
	if (type !== "stream" && type !== "none")
		throw new TopologyLostError(
			new UnexpectedRedisTypeError({ key: redrive, type }),
		);

	const transaction = connection.multi();
	for (const { envelope } of moves)
		transaction.xAdd(redrive, "*", { [ENVELOPE_FIELD]: asBuffer(envelope) });
	transaction.xDel(
		parking,
		moves.map(({ position }) => position),
	);
	transaction.set(mark, "", { PX: MARK_TTL_MS });
	await refusedForMemory(() => transaction.exec());
	return { moved: moves.length, skipped, last };
}

async function readPage(
	connection: RedisConnection,
	subscription: SubscriptionAddress,
	page: ParkingPage,
): Promise<readonly ParkedEntry[]> {
	if (page.after === LAST_STREAM_ID) return [];

	const start = page.after === undefined ? "-" : `(${page.after}`;
	const entries = await connection
		.withTypeMapping(BINARY_REPLIES)
		.xRange(parkingStreamKey(subscription), start, "+", {
			COUNT: page.limit,
		})
		.catch((cause: unknown) => {
			if (isErrorCode(cause, "NOPERM"))
				throw new TopologyReadRefusedError("permission", cause);
			if (isErrorCode(cause, "WRONGTYPE")) throw new TopologyLostError(cause);
			throw cause;
		});

	return (entries ?? []).map(({ id, message }) =>
		parkedEntry(id.toString(), message),
	);
}

function requireStreamId(position: string): void {
	const parts = STREAM_ID.exec(position);
	if (
		parts === null ||
		BigInt(parts[1]) > MAX_ID_PART ||
		BigInt(parts[2]) > MAX_ID_PART
	)
		throw unlistedPosition();
}

function parkedEntry(
	position: string,
	fields: Record<string, unknown>,
): ParkedEntry {
	const frame = fields[DEAD_LETTER_FIELD];
	if (Object.keys(fields).length !== 1 || !(frame instanceof Buffer))
		return {
			kind: "unreadable",
			position,
			error: new InvalidDeadLetterError("fields"),
		};

	return { kind: "frame", position, frame };
}

function asBuffer(bytes: Bytes): Buffer {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
