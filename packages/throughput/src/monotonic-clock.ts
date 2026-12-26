import { Clock } from "./clock";

export class MonotonicClock implements Clock {
	now(): number {
		return performance.now();
	}
}
