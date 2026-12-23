import { extensionIntervalMs } from "../domain/lease-extension";
import { CancelTimer, Clock } from "../ports/clock";
import { DeliveredMessage } from "../ports/consumer";
import { GoverningTerms } from "./governing-terms";

/**
 * Extends the lease of one delivery while it is held: every third of the
 * governing lease counted across the stretches it is held for, one extension
 * at a time, through the copy the broker gave out last, and none of a copy once
 * an extension finds it fenced.
 */
export class LeaseExtender {
	private dueAtMs: number;
	private extending = false;
	private fenced?: DeliveredMessage;
	private cancelExtension: CancelTimer = () => {};
	private unwatchLease: () => void = () => {};

	constructor(
		private readonly props: {
			readonly lastCopy: () => DeliveredMessage;
			readonly lease: GoverningTerms;
			readonly clock: Clock;
			readonly refused: (error: unknown) => void;
		},
	) {
		this.dueAtMs = this.aThirdFromNow();
	}

	hold(): void {
		this.schedule();
		this.unwatchLease = this.props.lease.onLeaseChange(() => {
			this.cancelExtension();
			this.dueAtMs = this.props.clock.monotonicNow();
			this.schedule();
		});
	}

	release(): void {
		this.unwatchLease();
		this.cancelExtension();
	}

	async whileHeld<T>(work: () => Promise<T>): Promise<T> {
		this.hold();
		try {
			return await work();
		} finally {
			this.release();
		}
	}

	private aThirdFromNow(): number {
		const { clock, lease } = this.props;

		return clock.monotonicNow() + extensionIntervalMs(lease.leaseMs);
	}

	private schedule(): void {
		const { clock } = this.props;
		const remainingMs = Math.max(0, this.dueAtMs - clock.monotonicNow());

		this.cancelExtension = clock.after(remainingMs, () => {
			this.dueAtMs = this.aThirdFromNow();
			this.schedule();
			if (!this.extending) void this.extend();
		});
	}

	private async extend(): Promise<void> {
		const copy = this.props.lastCopy();
		if (copy === this.fenced) return;

		this.extending = true;
		try {
			if ((await copy.extend()) === "fenced") this.fenced = copy;
		} catch (error) {
			this.props.refused(error);
		} finally {
			this.extending = false;
		}
	}
}
