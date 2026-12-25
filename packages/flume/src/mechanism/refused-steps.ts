import { Clock } from "../ports/clock";
import { Deadline } from "./deadline";

const REFUSED_STEP_REST_MS = 5 * 60_000;

export class RefusedSteps {
	private readonly restEnds = new Map<string, Deadline>();

	constructor(private readonly clock: Clock) {}

	get resting(): boolean {
		return Array.from(this.restEnds.values()).some((end) => !end.passed);
	}

	rests(step: string): boolean {
		return this.restEnds.get(step)?.passed === false;
	}

	includes(step: string): boolean {
		return this.restEnds.has(step);
	}

	add(step: string): void {
		this.restEnds.set(step, new Deadline(this.clock, REFUSED_STEP_REST_MS));
	}

	remove(step: string): void {
		this.restEnds.delete(step);
	}
}
