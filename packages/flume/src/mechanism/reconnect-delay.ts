import { Random } from "../ports/random";

const INITIAL_RECONNECT_DELAY_MS = 250;
export const MAX_RECONNECT_DELAY_MS = 10_000;

export function reconnectDelayMs(
	random: Random,
	failedAttempts: number,
): number {
	const ceiling = Math.min(
		MAX_RECONNECT_DELAY_MS,
		INITIAL_RECONNECT_DELAY_MS * 2 ** failedAttempts,
	);

	return Math.floor(random.fraction() * ceiling);
}
