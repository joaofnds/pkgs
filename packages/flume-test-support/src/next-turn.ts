import { SystemClock } from "@joaofnds/flume";
import { elapsed } from "@joaofnds/flume-test-support";

export function nextTurn(): Promise<void> {
	return elapsed(0, new SystemClock());
}
