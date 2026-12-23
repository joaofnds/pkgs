import { SystemClock } from "@joaofnds/flume";

export function nextTurn(): Promise<void> {
	return new SystemClock().turnEnd();
}
