import { SystemClock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { elapsed } from "./elapsed";
import { sendingAgainOn } from "./sending-again-on";

const systemClock = new SystemClock();

/** Lets a waiting request be sent again after `delayMs`, giving one that waits any less the time to be sent early. */
export async function sentAgainAfter(
	delayMs: number,
	clock: FakeClock,
): Promise<void> {
	await sendingAgainOn(clock);
	clock.advance(delayMs - 1);
	await elapsed(0, systemClock);
	clock.advance(1);
	await elapsed(0, systemClock);
}
