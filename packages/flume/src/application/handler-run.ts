import { CancelTimer, Clock } from "../ports/clock";
import { AttemptDelivery } from "./attempt-delivery";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { UnhandledEvent } from "./handler-outcome";
import { LeaseExtender } from "./lease-extender";

/** The time a handler has for one event, whose lease is held for as long as its signal has not aborted. */
export class HandlerRun {
	private readonly aborting = new AbortController();
	readonly signal: AbortSignal = this.aborting.signal;
	private readonly cutting = Promise.withResolvers<UnhandledEvent>();
	/** Resolves at the worker's stop deadline, whether or not the handler has returned. */
	readonly cut = this.cutting.promise;
	private readonly cancelDeadline: CancelTimer;
	private exceeded?: DeadlineExceededError;

	constructor(
		private readonly delivery: AttemptDelivery,
		clock: Clock,
		private readonly extension: LeaseExtender,
	) {
		const { sub, signal, cutoff } = delivery;

		this.cancelDeadline = clock.after(sub.handlerDeadlineMs, () => {
			this.exceeded = new DeadlineExceededError({
				operation: "handler",
				deadlineMs: sub.handlerDeadlineMs,
			});
			this.abort(this.exceeded);
		});
		signal.addEventListener("abort", this.onStop, { once: true });
		cutoff.addEventListener("abort", this.onCut, { once: true });
		extension.hold();
	}

	get pastDeadline(): DeadlineExceededError | undefined {
		return this.exceeded;
	}

	end(): void {
		const { signal, cutoff } = this.delivery;

		this.extension.release();
		this.cancelDeadline();
		signal.removeEventListener("abort", this.onStop);
		cutoff.removeEventListener("abort", this.onCut);
	}

	private readonly onStop = (): void => {
		this.abort(this.delivery.signal.reason);
	};

	private readonly onCut = (): void => {
		const cause: unknown = this.delivery.cutoff.reason;

		this.abort(cause);
		this.cutting.resolve({ status: "cut", cause });
	};

	private abort(reason: unknown): void {
		this.extension.release();
		this.aborting.abort(reason);
	}
}
