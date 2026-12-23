import {
	Bytes,
	InvalidDeadLetterError,
	ParkedEntry,
	ParkingLostError,
	ParkingPage,
	ParkingStore,
	RedriveOutcome,
	RedriveRules,
	SubscriptionAddress,
	TopologyLostError,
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
import { isErrorCode } from "./reply-codes";
import { StreamId } from "./stream-id";
import { topologyRead, topologyWrite } from "./topology-refusal";
import { UnexpectedRedisTypeError } from "./unexpected-redis-type-error";

const BINARY_REPLIES = { [RESP_TYPES.BLOB_STRING]: Buffer };

interface Move {
	readonly position: string;
	readonly envelope: Bytes;
}

interface Choices {
	readonly moves: readonly Move[];
	readonly skipped: readonly ParkedEntry[];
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
		requireListedPosition(page);

		return untilAborted(
			topologyRead(this.control, () =>
				readPage(this.control, subscription, page),
			),
			signal,
		);
	}

	async redrive(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		rules: RedriveRules,
		signal: AbortSignal,
	): Promise<RedriveOutcome> {
		requireListedPosition(page);

		// Only another removal from the parking or a write to a record entry
		// aborts an attempt, so each retry follows work that committed.
		for (;;) {
			try {
				return await topologyRead(this.transactions, () =>
					this.transactions.run(
						(connection) => redriveOnce(connection, subscription, page, rules),
						signal,
					),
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
	const topicEntry = topicEntryKey(subscription.topic);
	const subscriptionEntry = subscriptionEntryKey(subscription);

	await connection.watch([
		unparkMarkKey(subscription),
		topicEntry,
		subscriptionEntry,
	]);

	rules.admit({
		topic: await readStoredEntry(connection, topicEntry),
		subscription: await readStoredEntry(connection, subscriptionEntry),
	});

	const { moves, skipped } = choicesOf(
		await readPage(connection, subscription, page),
		rules,
	);
	if (moves.length === 0) return { moved: 0, skipped };

	await requireRedriveStream(connection, redriveStreamKey(subscription));
	await topologyWrite(connection, () => move(connection, subscription, moves));

	return { moved: moves.length, skipped };
}

function choicesOf(
	entries: readonly ParkedEntry[],
	rules: RedriveRules,
): Choices {
	const moves: Move[] = [];
	const skipped: ParkedEntry[] = [];

	for (const entry of entries) {
		const choice = rules.choose(entry);
		if (choice.kind === "move")
			moves.push({ position: entry.position, envelope: choice.envelope });
		else skipped.push(entry);
	}

	return { moves, skipped };
}

/** `MULTI` does not roll back: an `XADD` failing on a key of another type would still let the `XDEL` drop the batch from the parking. */
async function requireRedriveStream(
	connection: RedisConnection,
	key: string,
): Promise<void> {
	const type = await connection.type(key);
	if (type !== "stream")
		throw new TopologyLostError({
			lost: ["messages"],
			cause: new UnexpectedRedisTypeError({ key, type }),
		});
}

async function move(
	connection: RedisConnection,
	subscription: SubscriptionAddress,
	moves: readonly Move[],
): Promise<void> {
	const redrive = redriveStreamKey(subscription);
	const transaction = connection.multi();

	for (const { envelope } of moves)
		transaction.xAdd(redrive, "*", { [ENVELOPE_FIELD]: asBuffer(envelope) });

	transaction.xDel(
		parkingStreamKey(subscription),
		moves.map(({ position }) => position),
	);
	transaction.set(unparkMarkKey(subscription), "", { PX: MARK_TTL_MS });

	await transaction.exec();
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
			if (isErrorCode(cause, "WRONGTYPE")) throw new ParkingLostError(cause);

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
