import { Clock } from "../ports/clock";

export const REFUSED_STEP_REST_MS = 5 * 60_000;

/** The steps of one topic's sweep the broker refused when each last ran. */
export class RefusedSteps {
	private readonly refusedAtMs = new Map<string, number>();

	constructor(private readonly clock: Clock) {}

	get resting(): boolean {
		return [...this.refusedAtMs.keys()].some((step) => this.rests(step));
	}

	rests(step: string): boolean {
		const refusedAtMs = this.refusedAtMs.get(step);
		if (refusedAtMs === undefined) return false;

		return this.clock.monotonicNow() - refusedAtMs < REFUSED_STEP_REST_MS;
	}

	includes(step: string): boolean {
		return this.refusedAtMs.has(step);
	}

	add(step: string): void {
		this.refusedAtMs.set(step, this.clock.monotonicNow());
	}

	remove(step: string): void {
		this.refusedAtMs.delete(step);
	}
}
