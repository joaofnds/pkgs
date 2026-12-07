import { extensionIntervalMs } from "../domain/lease-extension";
import { CancelTimer, Clock } from "../ports/clock";
import { AttemptServices } from "./attempt-services";
import { GoverningTerms } from "./governing-terms";
import { AttemptReport, GuardedProbe } from "./guarded-probe";

/**
 * Extends a held delivery's lease every third of the governing lease, one
 * extension at a time, until stopped or an extension finds it fenced, and
 * reports each refused extension as a failed settlement.
 */
export class LeaseExtender {
	private cancelExtension: CancelTimer;
	private readonly unwatchLease: () => void;
	private extending = false;
	private readonly clock: Clock;
	private readonly probe: GuardedProbe;

	constructor(
		private readonly attempt: AttemptReport,
		private readonly lease: GoverningTerms,
		{ clock, probe }: AttemptServices,
	) {
		this.clock = clock;
		this.probe = probe;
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
			this.attempt.msg.extend().then(
				(hold) => {
					this.extending = false;
					if (hold === "fenced") this.stop();
				},
				(error: unknown) => {
					this.extending = false;
					this.probe.settlementFailed(this.attempt, error, "extend");
				},
			);
		});
	}
}
