import { CancelTimer } from "../ports/clock";
import { AttemptDelivery } from "./attempt-delivery";
import { AttemptServices } from "./attempt-services";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { LeaseExtender } from "./lease-extender";

export class HandlerRun {
	readonly signal: AbortSignal;
	private readonly deadline = new AbortController();
	private readonly cancelDeadline: CancelTimer;

	constructor(
		{ sub, signal, cutoff }: AttemptDelivery,
		{ clock }: AttemptServices,
		private readonly extension: LeaseExtender,
	) {
		this.signal = AbortSignal.any([signal, cutoff, this.deadline.signal]);
		this.cancelDeadline = clock.after(sub.handlerDeadlineMs, () =>
			this.deadline.abort(
				new DeadlineExceededError({
					operation: "handler",
					deadlineMs: sub.handlerDeadlineMs,
				}),
			),
		);
		extension.hold();
		this.signal.addEventListener("abort", extension.release, { once: true });
	}

	end(): void {
		this.extension.release();
		this.cancelDeadline();
		this.signal.removeEventListener("abort", this.extension.release);
	}

	throwIfPastDeadline(): void {
		this.deadline.signal.throwIfAborted();
	}
}
