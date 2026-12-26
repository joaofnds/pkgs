import { RetentionStrategy, Topic } from "@joaofnds/flume";
import {
	GapTotals,
	ParkedExpiry,
	ParkedExpiryTotals,
	ParkingSweep,
	SubscriptionAddress,
	SubscriptionGaps,
	SweptGap,
} from "@joaofnds/flume/adapter";

import { RedisRetentionSweep } from "../../src/redis-retention-sweep";

export const CUTOFF_MS = 4_000;
export const PERIOD_MS = 60_000;
export const SHORT_PERIOD_MS = 5;

export interface SweepOptions {
	readonly strategy?: RetentionStrategy;
	readonly cutoffServerMs?: number;
	readonly periodMs?: number;
	readonly signal?: AbortSignal;
	readonly by?: RedisRetentionSweep;
	readonly counted?: (gap: SweptGap) => void;
	readonly parkings?: readonly ParkingSweep[];
	readonly expired?: (expiry: ParkedExpiry) => void;
}

export class SweepRuns {
	constructor(private readonly retention: RedisRetentionSweep) {}

	async run(
		topic: Topic,
		{
			strategy = "window",
			cutoffServerMs = CUTOFF_MS,
			periodMs = PERIOD_MS,
			signal = new AbortController().signal,
			by = this.retention,
			counted = () => {},
			parkings = [],
			expired = () => {},
		}: SweepOptions = {},
	): Promise<void> {
		await by.sweep({
			topic,
			strategy,
			cutoffServerMs,
			periodMs,
			signal,
			counted,
			parkings,
			expired,
		});
	}

	async reported(
		topic: Topic,
		options: SweepOptions = {},
	): Promise<SweptGap[]> {
		const counted: SweptGap[] = [];

		await this.run(topic, {
			...options,
			counted: (gap) => counted.push(gap),
		});

		return counted;
	}

	async maybeTotalsOf(
		subscription: SubscriptionAddress,
	): Promise<GapTotals | undefined> {
		const gaps = await this.maybeGapsOf(subscription);
		return gaps?.totals;
	}

	async maybeExpiredOf(
		subscription: SubscriptionAddress,
	): Promise<ParkedExpiryTotals | undefined> {
		const gaps = await this.maybeGapsOf(subscription);
		return gaps?.parked;
	}

	private async maybeGapsOf(
		address: SubscriptionAddress,
	): Promise<SubscriptionGaps | undefined> {
		const gaps = await this.retention.gaps(address.topic);
		return gaps.find(
			({ subscription }) => subscription.key() === address.key(),
		);
	}
}
