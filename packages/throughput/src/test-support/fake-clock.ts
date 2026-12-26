import { Clock } from "../clock";

export class FakeClock implements Clock {
	private time = 0;

	now(): number {
		return this.time;
	}

	advance(ms: number) {
		this.time += ms;
	}
}
