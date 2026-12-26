import {
	DeadlineExceededError,
	Event,
	EventHandler,
	HandlerContext,
} from "@joaofnds/flume";

import { Collector } from "../collector";

export interface DeadlineRun {
	readonly deliveryCount: number;
	readonly abortedAtDeadline: boolean;
}

export class DeadlineHandler implements EventHandler {
	constructor(private readonly runs: Collector<DeadlineRun>) {}

	async handle(
		{ deliveryCount }: Event,
		{ signal }: HandlerContext,
	): Promise<void> {
		if (deliveryCount === 1) {
			await new Promise((aborted) =>
				signal.addEventListener("abort", aborted, { once: true }),
			);
		}
		this.runs.add({
			deliveryCount,
			abortedAtDeadline: signal.reason instanceof DeadlineExceededError,
		});
	}
}
