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

type Trims = "approximately" | "exactly";

interface ParkingChunk {
	readonly removed: number;
	readonly intent: string;
}

/** Removes a subscription's parked messages stored before its parking's cutoff, and counts them into its expired parked messages. */
export class ParkingTrim {
	constructor(
		private readonly transactions: SweepTransactions,
		private readonly intents: SweepIntents,
	) {}

	/** Trims approximately until a chunk removes nothing, then once exactly, since an approximate trim keeps a message until its node fills. */
	async trim(
		{ subscription, cutoffMs }: ParkingSweep,
		{ signal, expired }: TopicSweep,
	): Promise<void> {
		const { topic } = subscription;
		const cutoff = StreamId.firstAt(cutoffMs);
		let trims: Trims = "approximately";

		while (!signal.aborted) {
			const { removed, intent } = await this.transactions.runSweepWork(
				(connection) => trimChunk(connection, subscription, { cutoff, trims }),
			);
			const recorded = await this.intents.settle(
				{ topic, id: intent },
				{
					find: async () => expiriesOf(subscription, removed),
					increment: expiryIncrement,
				},
			);

			for (const expiry of recorded) expired(expiry);
			if (trims === "exactly") return;

			trims = removed === 0 ? "exactly" : "approximately";
		}
	}
}

async function trimChunk(
	connection: RedisConnection,
	subscription: SubscriptionAddress,
	{ cutoff, trims }: { readonly cutoff: StreamId; readonly trims: Trims },
): Promise<ParkingChunk> {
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
