import { untilAborted } from "./until-aborted";

export class InFlightWork {
	private readonly running = new Set<Promise<void>>();

	track(work: Promise<void>): Promise<void> {
		const settled = () => this.running.delete(work);

		this.running.add(work);
		work.then(settled, settled);

		return work;
	}

	async settled(): Promise<void> {
		await Promise.allSettled(this.running);
	}

	async drained(signal: AbortSignal): Promise<void> {
		if (this.running.size === 0) return;

		await untilAborted(this.settled(), signal);
	}
}
