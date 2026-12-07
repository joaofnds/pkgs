import { CancelTimer, Clock } from "../ports/clock";
import {
	DeadlineExceededError,
	DeadlineOperation,
} from "./deadline-exceeded-error";

const RESERVE_MS = 1_000;

export interface DeadlineTimer {
	readonly deadline: AbortSignal;
	readonly cancel: CancelTimer;
}

export interface ReservedTimers extends DeadlineTimer {
	readonly cutoff: AbortSignal;
}

/** Starts the timer that aborts its signal with the operation's `DeadlineExceededError` once `deadlineMs` pass on `clock`. */
export function startDeadline(
	clock: Clock,
	operation: DeadlineOperation,
	deadlineMs: number,
): DeadlineTimer {
	const deadline = new AbortController();
	const cancel = clock.after(deadlineMs, () =>
		deadline.abort(new DeadlineExceededError({ operation, deadlineMs })),
	);
	return { deadline: deadline.signal, cancel };
}

/** The deadline an operation ends by, and the earlier cutoff at which it stops its work, keeping the time between, its reserve, to undo or release what that work holds and to close. */
export class ReservedDeadline {
	private readonly cutoffMs: number;

	constructor(
		private readonly operation: DeadlineOperation,
		private readonly deadlineMs: number,
	) {
		this.cutoffMs =
			deadlineMs - Math.min(RESERVE_MS, Math.floor(deadlineMs / 2));
	}

	start(clock: Clock): ReservedTimers {
		const timer = startDeadline(clock, this.operation, this.deadlineMs);
		const cutoff = new AbortController();
		const cancelCutoff = clock.after(this.cutoffMs, () =>
			cutoff.abort(
				new DeadlineExceededError({
					operation: this.operation,
					deadlineMs: this.deadlineMs,
				}),
			),
		);

		return {
			deadline: timer.deadline,
			cutoff: cutoff.signal,
			cancel: () => {
				cancelCutoff();
				timer.cancel();
			},
		};
	}
}
