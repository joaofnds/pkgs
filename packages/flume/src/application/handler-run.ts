import { Subscription } from "../domain/subscription";
import { CancelTimer, Clock } from "../ports/clock";
import { DeliveredMessage } from "../ports/consumer";
import { DeadlineExceededError } from "./deadline-exceeded-error";

export class HandlerRun {
	readonly signal: AbortSignal;
	private readonly deadline = new AbortController();
	private readonly cancelDeadline: CancelTimer;
	private cancelExtension: CancelTimer;

	constructor(
		private readonly sub: Subscription,
		private readonly msg: DeliveredMessage,
		binding: AbortSignal,
		private readonly clock: Clock,
	) {
		this.signal = AbortSignal.any([binding, this.deadline.signal]);
		this.cancelExtension = this.scheduleExtension();
		this.cancelDeadline = clock.after(sub.handlerDeadlineMs, () =>
			this.deadline.abort(
				new DeadlineExceededError({
					operation: "handler",
					deadlineMs: sub.handlerDeadlineMs,
				}),
			),
		);
		this.signal.addEventListener("abort", this.stopExtending, { once: true });
	}

	end(): void {
		this.stopExtending();
		this.cancelDeadline();
		this.signal.removeEventListener("abort", this.stopExtending);
	}

	throwIfPastDeadline(): void {
		this.deadline.signal.throwIfAborted();
	}

	private readonly stopExtending = (): void => this.cancelExtension();

	private scheduleExtension(): CancelTimer {
		return this.clock.after(Math.floor(this.sub.leaseMs / 3), () => {
			this.cancelExtension = this.scheduleExtension();
			this.msg.extend().then(
				(hold) => {
					if (hold === "fenced") this.stopExtending();
				},
				() => {},
			);
		});
	}
}
