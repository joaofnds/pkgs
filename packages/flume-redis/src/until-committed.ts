import { Clock, Random } from "@joaofnds/flume";
import { pause } from "@joaofnds/flume/adapter";
import { WatchError } from "redis";

import { TransactionContendedError } from "./transaction-contended-error";

const MAX_ATTEMPTS = 11;
const INITIAL_DELAY_MS = 10;
const MAX_DELAY_MS = 500;

export interface CommitWaits {
	readonly clock: Clock;
	readonly random: Random;
	readonly signals: readonly AbortSignal[];
}

export async function untilCommitted<T>(
	attempt: () => Promise<T>,
	{ clock, random, signals }: CommitWaits,
): Promise<T> {
	for (let aborted = 1; ; aborted += 1) {
		try {
			return await attempt();
		} catch (cause) {
			if (!(cause instanceof WatchError)) throw cause;

			if (aborted === MAX_ATTEMPTS) {
				throw new TransactionContendedError(aborted, cause);
			}
		}

		await pause(contentionDelayMs(random, aborted), { clock, signals });
	}
}

function contentionDelayMs(random: Random, aborted: number): number {
	const ceiling = Math.min(MAX_DELAY_MS, INITIAL_DELAY_MS * 2 ** (aborted - 1));
	return Math.floor(random.fraction() * ceiling);
}
