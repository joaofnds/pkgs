import { SystemClock } from "@joaofnds/flume";
import { elapsed } from "./elapsed";

export function nextTurn(): Promise<void> {
	return elapsed(0, new SystemClock());
}
