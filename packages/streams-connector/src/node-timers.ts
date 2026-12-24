import { setTimeout } from "node:timers/promises";
import { Injectable } from "@nestjs/common";
import { Timers } from "./timers";

@Injectable()
export class NodeTimers implements Timers {
	async pause(ms: number, signal: AbortSignal) {
		await Promise.allSettled([setTimeout(ms, undefined, { signal })]);
	}

	async pauseBeforeRetry(ms: number, signal: AbortSignal) {
		await this.pause(ms * (1 + Math.random()), signal);
	}
}
