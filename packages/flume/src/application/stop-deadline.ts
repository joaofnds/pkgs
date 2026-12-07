import { CancelTimer, Clock } from "../ports/clock";
import { DeadlineExceededError } from "./deadline-exceeded-error";

const RELEASE_RESERVE_MS = 1_000;

export interface StopTimers {
	readonly deadline: AbortSignal;
	readonly cutoff: AbortSignal;
	readonly cancel: CancelTimer;
}

/** The deadline a stop ends by, and the earlier cutoff at which it stops waiting on handlers, keeping the time between to release their deliveries and close. */
export class StopDeadline {
	private readonly cutoffMs: number;

	constructor(private readonly deadlineMs: number) {
		this.cutoffMs =
			deadlineMs - Math.min(RELEASE_RESERVE_MS, Math.floor(deadlineMs / 2));
	}

	start(clock: Clock): StopTimers {
		const deadline = new AbortController();
		const cutoff = new AbortController();
		const cancelDeadline = clock.after(this.deadlineMs, () =>
			deadline.abort(this.exceeded()),
		);
		const cancelCutoff = clock.after(this.cutoffMs, () =>
			cutoff.abort(this.exceeded()),
		);

		return {
			deadline: deadline.signal,
			cutoff: cutoff.signal,
			cancel: () => {
				cancelCutoff();
				cancelDeadline();
			},
		};
	}

	private exceeded(): DeadlineExceededError {
		return new DeadlineExceededError({
			operation: "stop",
			deadlineMs: this.deadlineMs,
		});
	}
}
