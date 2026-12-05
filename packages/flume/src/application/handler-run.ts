import { extensionIntervalMs } from "../domain/lease-extension";
import { Subscription } from "../domain/subscription";
import { CancelTimer, Clock } from "../ports/clock";
import { DeliveredMessage } from "../ports/consumer";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { GoverningTerms } from "./governing-terms";
import { GuardedProbe } from "./guarded-probe";

export class HandlerRun {
	readonly signal: AbortSignal;
	private readonly deadline = new AbortController();
	private readonly cancelDeadline: CancelTimer;
	private cancelExtension: CancelTimer;
	private readonly unwatchLease: () => void;
	private extending = false;

	constructor(
		private readonly sub: Subscription,
		private readonly lease: GoverningTerms,
		private readonly msg: DeliveredMessage,
		binding: AbortSignal,
		private readonly clock: Clock,
		private readonly probe: GuardedProbe,
	) {
		this.signal = AbortSignal.any([binding, this.deadline.signal]);
		this.cancelExtension = this.scheduleExtension(this.extensionPeriodMs());
		this.unwatchLease = lease.onLeaseChange(this.leaseChanged);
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

	private readonly stopExtending = (): void => {
		this.unwatchLease();
		this.cancelExtension();
	};

	private readonly leaseChanged = (): void => {
		this.cancelExtension();
		this.cancelExtension = this.scheduleExtension(0);
	};

	private extensionPeriodMs(): number {
		return extensionIntervalMs(this.lease.leaseMs);
	}

	private scheduleExtension(delayMs: number): CancelTimer {
		return this.clock.after(delayMs, () => {
			this.cancelExtension = this.scheduleExtension(this.extensionPeriodMs());
			if (this.extending) return;

			this.extending = true;
			this.msg.extend().then(
				(hold) => {
					this.extending = false;
					if (hold === "fenced") this.stopExtending();
				},
				(error: unknown) => {
					this.extending = false;
					this.probe.settlementFailed(
						this.sub,
						this.msg,
						error,
						"extend",
						true,
					);
				},
			);
		});
	}
}
