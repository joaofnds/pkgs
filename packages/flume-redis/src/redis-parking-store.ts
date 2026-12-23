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
import { asBuffer } from "./as-buffer";
import { readStoredEntry } from "./read-stored-entry";
import { RedisConnection } from "./redis-connection";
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
import { isErrorCode, refusedForMemory } from "./reply-codes";
import { StreamId } from "./stream-id";
import { UnexpectedRedisTypeError } from "./unexpected-redis-type-error";

const BINARY_REPLIES = { [RESP_TYPES.BLOB_STRING]: Buffer };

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

		requireListedPosition(page);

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

		requireListedPosition(page);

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
	if (type !== "stream")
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
	const { after } = page;
	// The server refuses to read past the last id a stream can hold.
	if (after !== undefined && StreamId.parse(after).isLast) return [];

	const start = after === undefined ? "-" : `(${after}`;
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

function requireListedPosition({ after }: ParkingPage): void {
	if (after !== undefined && !StreamId.canParse(after))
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
