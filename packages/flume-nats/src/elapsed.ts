import { Clock } from "@joaofnds/flume";

export function elapsed(delayMs: number, clock: Clock): Promise<void> {
	return new Promise((resolve) => {
		clock.after(delayMs, resolve);
	});
}
