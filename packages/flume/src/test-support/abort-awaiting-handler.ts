import { type Event, type EventHandler, type HandlerContext } from "../index";
import { pendingUntil } from "../testing/pending-until";
import { rejectionOf } from "./rejection-of";

export class AbortAwaitingHandler implements EventHandler {
	private readonly runs: PromiseWithResolvers<AbortSignal>[] = [];
	private started = 0;

	async handle(_event: Event, { signal }: HandlerContext): Promise<void> {
		this.run(this.started).resolve(signal);
		this.started += 1;

		await rejectionOf(pendingUntil(signal));
	}

	signalOfRun(order: number): Promise<AbortSignal> {
		return this.run(order - 1).promise;
	}

	private run(index: number): PromiseWithResolvers<AbortSignal> {
		this.runs[index] ??= Promise.withResolvers<AbortSignal>();

		return this.runs[index];
	}
}
