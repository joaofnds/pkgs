import { CancelTimer } from "../ports/clock";
import { AttemptDelivery } from "./attempt-delivery";
import { AttemptServices } from "./attempt-services";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { LeaseExtender } from "./lease-extender";

export class HandlerRun {
	readonly signal: AbortSignal;
	private readonly deadline = new AbortController();
	private readonly cancelDeadline: CancelTimer;
	private readonly extension: LeaseExtender;

	constructor(
		{ sub, terms, msg, signal, cutoff }: AttemptDelivery,
		services: AttemptServices,
	) {
		this.signal = AbortSignal.any([signal, cutoff, this.deadline.signal]);
		this.extension = new LeaseExtender(
			{ sub, msg, handlerInvoked: true },
			terms,
			services,
		);
		this.cancelDeadline = services.clock.after(sub.handlerDeadlineMs, () =>
			this.deadline.abort(
				new DeadlineExceededError({
					operation: "handler",
					deadlineMs: sub.handlerDeadlineMs,
				}),
			),
		);
		this.signal.addEventListener("abort", this.extension.stop, { once: true });
	}

	end(): void {
		this.extension.stop();
		this.cancelDeadline();
		this.signal.removeEventListener("abort", this.extension.stop);
	}

	throwIfPastDeadline(): void {
		this.deadline.signal.throwIfAborted();
	}
}
