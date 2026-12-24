import { setTimeout } from "node:timers/promises";
import { Injectable } from "@nestjs/common";
import { Timers } from "./timers";

@Injectable()
export class NodeTimers implements Timers {
	async pause(ms: number, signal: AbortSignal) {
		try {
			await setTimeout(ms, undefined, { signal });
		} catch (error) {
			if (!signal.aborted) throw error;
		}
	}

	async pauseBeforeRetry(ms: number, signal: AbortSignal) {
		await this.pause(ms * (1 + Math.random()), signal);
	}
}
