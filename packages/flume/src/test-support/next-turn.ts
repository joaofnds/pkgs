import { SystemClock } from "../clock/system-clock";

export function nextTurn(): Promise<void> {
	return new SystemClock().turnEnd();
}
