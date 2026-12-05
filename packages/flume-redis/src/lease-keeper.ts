import { CancelTimer, Clock, Hold } from "@joaofnds/flume";

/**
 * Extends a held delivery's lease every interval until stopped or fenced,
 * one extension at a time, for settlements that can outlast a lease.
 */
export class LeaseKeeper {
	private cancel: CancelTimer;
	private extending = false;

	constructor(
		private readonly clock: Clock,
		private readonly intervalMs: number,
		private readonly extend: () => Promise<Hold>,
	) {
		this.cancel = this.schedule();
	}

	stop(): void {
		this.cancel();
	}

	private schedule(): CancelTimer {
		return this.clock.after(this.intervalMs, () => {
			this.cancel = this.schedule();
			if (this.extending) return;

			this.extending = true;
			this.extend().then(
				(hold) => {
					this.extending = false;
					if (hold === "fenced") this.stop();
				},
				() => {
					this.extending = false;
				},
			);
		});
	}
}
