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

	until(condition: string, met: () => boolean): Promise<void> {
		if (met()) return Promise.resolve();

		const waiting = Promise.withResolvers<void>();
		const recheck = () => {
			if (!met()) return;

			finish();
			waiting.resolve();
		};
		const cancel = this.clock.after(this.withinMs, () => {
			finish();
			waiting.reject(new ConditionTimeoutError(condition, this.withinMs));
		});
		const finish = () => {
			cancel();
			this.rechecks.delete(recheck);
		};

		this.rechecks.add(recheck);
		return waiting.promise;
	}

	poll(condition: string, met: () => boolean): Promise<void> {
		let cancel: CancelTimer = () => {};
		const tick = () => {
			this.changed();
			cancel = this.clock.after(POLL_MS, tick);
		};
		cancel = this.clock.after(POLL_MS, tick);

		return this.until(condition, met).finally(() => cancel());
	}
}
