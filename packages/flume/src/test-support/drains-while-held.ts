import { RetentionSweeper } from "../application/retention-sweeper";
import { settlesWithinATurn } from "./settles-within-a-turn";

export async function drainsWhileHeld(
	sweeper: RetentionSweeper,
	release: () => void,
): Promise<boolean> {
	sweeper.stop();
	const drained = sweeper.drained(new AbortController().signal);
	const drainedWhileHeld = await settlesWithinATurn(drained);

	release();
	await drained;

	return drainedWhileHeld;
}
