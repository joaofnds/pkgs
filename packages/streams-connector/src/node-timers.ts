import { setImmediate, setTimeout } from "node:timers/promises";
import { SetIntervalTicker } from "@joaofnds/throughput";
import { Inject, Injectable } from "@nestjs/common";
import type { Random } from "./random";
import { SystemRandom } from "./system-random";
import { Timers } from "./timers";

@Injectable()
export class NodeTimers implements Timers {
	constructor(@Inject(SystemRandom) private readonly random: Random) {}

	async pause(ms: number, signal: AbortSignal) {
		try {
			await setTimeout(ms, undefined, { signal });
		} catch (error) {
			if (!signal.aborted) throw error;
		}
	}

	async pauseBeforeRetry(ms: number, signal: AbortSignal) {
		await this.pause(ms * (1 + this.random.fraction()), signal);
	}

	async pauseForIO() {
		await setImmediate();
	}

	ticker() {
		return new SetIntervalTicker();
	}

	now() {
		return Date.now();
	}
}
