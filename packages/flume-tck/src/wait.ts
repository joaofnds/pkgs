import { CancelTimer, Clock } from "@joaofnds/flume";
import { ConditionTimeoutError } from "./condition-timeout-error";

const POLL_MS = 10;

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

		const withinMs = this.withinMs + afterMs;
		const waiting = Promise.withResolvers<void>();
		const recheck = () => {
			if (!met()) return;

			finish();
			waiting.resolve();
		};
		const cancel = this.clock.after(withinMs, () => {
			finish();
			waiting.reject(new ConditionTimeoutError(condition, withinMs));
		});
		const finish = () => {
			cancel();
			this.rechecks.delete(recheck);
		};

		this.rechecks.add(recheck);
		return waiting.promise;
	}

	/** Runs `work` with a signal that aborts with `ConditionTimeoutError` once the delivery timeout passes. */
	async within<T>(
		condition: string,
		work: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		const deadline = new AbortController();
		const cancel = this.clock.after(this.withinMs, () =>
			deadline.abort(new ConditionTimeoutError(condition, this.withinMs)),
		);

		try {
			return await work(deadline.signal);
		} finally {
			cancel();
		}
	}

	poll(
		condition: string,
		met: () => boolean,
		options?: { afterMs?: number },
	): Promise<void> {
		let cancel: CancelTimer = () => {};
		const tick = () => {
			this.changed();
			cancel = this.clock.after(POLL_MS, tick);
		};
		cancel = this.clock.after(POLL_MS, tick);

		return this.until(condition, met, options).finally(() => cancel());
	}
}
