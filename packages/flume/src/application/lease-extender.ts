import { extensionIntervalMs } from "../domain/lease-extension";
import { Subscription } from "../domain/subscription";
import { CancelTimer, Clock } from "../ports/clock";
import { DeliveredMessage } from "../ports/consumer";
import { GoverningTerms } from "./governing-terms";
import { GuardedProbe } from "./guarded-probe";

/**
 * Extends a held delivery's lease every third of the governing lease, one
 * extension at a time, until stopped or an extension finds it fenced, and
 * reports each refused extension as a failed settlement.
 */
export class LeaseExtender {
	private cancelExtension: CancelTimer;
	private readonly unwatchLease: () => void;
	private extending = false;

	constructor(
		private readonly sub: Subscription,
		private readonly lease: GoverningTerms,
		private readonly msg: DeliveredMessage,
		private readonly clock: Clock,
		private readonly probe: GuardedProbe,
		private readonly handlerInvoked: boolean,
	) {
		this.cancelExtension = this.scheduleExtension(this.extensionPeriodMs());
		this.unwatchLease = lease.onLeaseChange(this.leaseChanged);
	}

	readonly stop = (): void => {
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
					if (hold === "fenced") this.stop();
				},
				(error: unknown) => {
					this.extending = false;
					this.probe.settlementFailed(
						this.sub,
						this.msg,
						error,
						"extend",
						this.handlerInvoked,
					);
				},
			);
		});
	}
}
