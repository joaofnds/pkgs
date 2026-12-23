import { CancelTimer, Clock } from "../ports/clock";
import { AttemptDelivery } from "./attempt-delivery";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { UnhandledEvent } from "./handler-outcome";
import { LeaseExtender } from "./lease-extender";

/** The time a handler has for one event, whose lease is held for as long as its signal has not aborted. */
export class HandlerRun {
	readonly signal: AbortSignal;
	private readonly deadline = new AbortController();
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

		this.signal = AbortSignal.any([signal, cutoff, this.deadline.signal]);
		this.cancelDeadline = clock.after(sub.handlerDeadlineMs, () => {
			this.exceeded = new DeadlineExceededError({
				operation: "handler",
				deadlineMs: sub.handlerDeadlineMs,
			});
			this.deadline.abort(this.exceeded);
		});
		this.signal.addEventListener("abort", this.release, { once: true });
		cutoff.addEventListener("abort", this.onCut, { once: true });
		extension.hold();
	}

	get pastDeadline(): DeadlineExceededError | undefined {
		return this.exceeded;
	}

	end(): void {
		this.release();
		this.cancelDeadline();
		this.signal.removeEventListener("abort", this.release);
		this.delivery.cutoff.removeEventListener("abort", this.onCut);
	}

	private readonly release = (): void => {
		this.extension.release();
	};

	private readonly onCut = (): void => {
		this.cutting.resolve({
			status: "cut",
			cause: this.delivery.cutoff.reason,
		});
	};
}
