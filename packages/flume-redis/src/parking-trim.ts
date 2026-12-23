import {
	ParkedExpiry,
	ParkingSweep,
	SubscriptionAddress,
	TopicSweep,
} from "@joaofnds/flume";
import { expiryIncrement } from "./gap-totals-store";
import { RedisConnection } from "./redis-connection";
import {
	groupName,
	MARK_TTL_MS,
	parkingStreamKey,
	sweepIntentKey,
	unparkMarkKey,
} from "./redis-keys";
import { StreamId } from "./stream-id";
import { CHUNK_ENTRIES } from "./sweep-chunk";
import { SweepIntents } from "./sweep-intents";
import { SweepTransactions } from "./sweep-transactions";

interface ChunkTrim {
	readonly cutoff: StreamId;
	readonly trims: "approximately" | "exactly";
}

interface TrimmedChunk {
	readonly removed: number;
	readonly intent: string;
}

export class ParkingTrim {
	constructor(
		private readonly transactions: SweepTransactions,
		private readonly intents: SweepIntents,
	) {}

	/** An approximate trim keeps a message until its node fills, so once a chunk removes nothing, one exact trim takes the rest. */
	async trim(
		{ subscription, cutoffServerMs }: ParkingSweep,
		{ signal, expired }: TopicSweep,
	): Promise<void> {
		const { topic } = subscription;
		const cutoff = StreamId.firstAt(cutoffServerMs);
		let trims: ChunkTrim["trims"] = "approximately";

		while (!signal.aborted) {
			const chunk = await this.transactions.runSweepWork((connection) =>
				trimAged(connection, subscription, { cutoff, trims }),
			);
			if (chunk === undefined) return;

			const { removed, intent } = chunk;
			const recorded = await this.intents.settle(
				{ topic, id: intent },
				{
					find: async () => expiriesOf(subscription, removed),
					increment: expiryIncrement,
				},
			);

			for (const expiry of recorded) expired(expiry);

			trims = removed === 0 ? "exactly" : "approximately";
		}
	}
}

/** `MULTI` does not roll back, so a trim that failed inside it on a key of another type would leave an intent that counts a message no one parked. */
async function trimAged(
	connection: RedisConnection,
	subscription: SubscriptionAddress,
	chunk: ChunkTrim,
): Promise<TrimmedChunk | undefined> {
	const aged = await connection.xRange(
		parkingStreamKey(subscription),
		"-",
		`(${chunk.cutoff}`,
		{ COUNT: 1 },
	);
	if ((aged ?? []).length === 0) return undefined;

	return trimChunk(connection, subscription, chunk);
}

async function trimChunk(
	connection: RedisConnection,
	subscription: SubscriptionAddress,
	{ cutoff, trims }: ChunkTrim,
): Promise<TrimmedChunk> {
	const [removed, intent] = await connection
		.multi()
		.xTrim(
			parkingStreamKey(subscription),
			"MINID",
			cutoff.toString(),
			trims === "exactly"
				? undefined
				: { strategyModifier: "~", LIMIT: CHUNK_ENTRIES },
		)
		.xAdd(sweepIntentKey(subscription.topic), "*", {
			park: groupName(subscription),
		})
		.set(unparkMarkKey(subscription), "", { PX: MARK_TTL_MS })
		.execTyped();

	return { removed: Number(removed), intent: String(intent) };
}

function expiriesOf(
	subscription: SubscriptionAddress,
	removed: number,
): readonly ParkedExpiry[] {
	return removed > 0 ? [{ subscription, count: removed, bound: "exact" }] : [];
}
