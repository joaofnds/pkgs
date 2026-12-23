import { SystemClock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { ScriptedPulls } from "./scripted-pulls";

const systemClock = new SystemClock();

export function pullsSent(source: ScriptedPulls, times: number): Promise<void> {
	return pollUntil(
		`${times} pulls are sent`,
		() => source.sent === times,
		1_000,
		systemClock,
	);
}
