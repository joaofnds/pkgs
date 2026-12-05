import { Subscription } from "../domain/subscription";
import { CancelTimer, Clock } from "../ports/clock";
import { DeliveredMessage } from "../ports/consumer";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { GoverningTerms } from "./governing-terms";
import { GuardedProbe } from "./guarded-probe";
import { LeaseExtender } from "./lease-extender";

export class HandlerRun {
	readonly signal: AbortSignal;
	private readonly deadline = new AbortController();
	private readonly cancelDeadline: CancelTimer;
	private readonly extension: LeaseExtender;

	constructor(
		sub: Subscription,
		lease: GoverningTerms,
		msg: DeliveredMessage,
		binding: AbortSignal,
		clock: Clock,
		probe: GuardedProbe,
	) {
		this.signal = AbortSignal.any([binding, this.deadline.signal]);
		this.extension = new LeaseExtender(sub, lease, msg, clock, probe, true);
		this.cancelDeadline = clock.after(sub.handlerDeadlineMs, () =>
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
