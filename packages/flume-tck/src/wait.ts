import { Clock } from "@joaofnds/flume";
import { pollUntil, withinDeadline } from "@joaofnds/flume-test-support";

export class ConditionWait {
	private readonly rechecks = new Set<() => void>();

	constructor(
		private readonly clock: Clock,
		private readonly withinMs: number,
	) {}

	changed(): void {
		for (const recheck of [...this.rechecks]) recheck();
	}

	/** Waits the delivery timeout, plus `afterMs` for a case that must first let that much time pass. */
	until(
		condition: string,
		met: () => boolean,
		{ afterMs = 0 }: { afterMs?: number } = {},
	): Promise<void> {
		if (met()) return Promise.resolve();

		return withinDeadline(
			condition,
			(signal) => {
				const waiting = Promise.withResolvers<void>();
				const recheck = () => {
					if (!met()) return;

					this.rechecks.delete(recheck);
					waiting.resolve();
				};
				signal.addEventListener(
					"abort",
					() => {
						this.rechecks.delete(recheck);
						waiting.reject(signal.reason);
					},
					{ once: true },
				);

				this.rechecks.add(recheck);
				return waiting.promise;
			},
			this.withinMs + afterMs,
			this.clock,
		);
	}

	/** Runs `work` with a signal that aborts with `ConditionUnmetError` once the delivery timeout passes. */
	within<T>(
		condition: string,
		work: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		return withinDeadline(condition, work, this.withinMs, this.clock);
	}

	/** Checks `met` every 10 ms, within the delivery timeout plus `afterMs`. */
	poll(
		condition: string,
		met: () => boolean | Promise<boolean>,
		{ afterMs = 0 }: { afterMs?: number } = {},
	): Promise<void> {
		return pollUntil(condition, met, this.withinMs + afterMs, this.clock);
	}
}
