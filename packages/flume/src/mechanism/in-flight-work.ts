import { untilAborted } from "./until-aborted";

/** Work started and not yet settled, which a stop can wait for. */
export class InFlightWork {
	private readonly running = new Set<Promise<void>>();

	track(work: Promise<void>): Promise<void> {
		const settled = () => this.running.delete(work);
		this.running.add(work);
		work.then(settled, settled);

		return work;
	}

	/** Waits for the work running now, whether it succeeds or fails. */
	async settled(): Promise<void> {
		await Promise.allSettled(this.running);
	}

	/** Waits for the work running now, and rejects with `signal`'s reason when it aborts first. */
	async drained(signal: AbortSignal): Promise<void> {
		if (this.running.size === 0) return;

		await untilAborted(this.settled(), signal);
	}
}
