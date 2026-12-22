import { extensionIntervalMs } from "../domain/lease-extension";
import { CancelTimer, Clock } from "../ports/clock";
import { DeliveredMessage } from "../ports/consumer";
import { GoverningTerms } from "./governing-terms";

/**
 * Extends the lease of one delivery while it is held: every third of the
 * governing lease counted across the stretches it is held for, one extension
 * at a time, and none once an extension finds the delivery fenced.
 */
export class LeaseExtender {
	private dueAtMs: number;
	private extending = false;
	private cancelExtension: CancelTimer = () => {};
	private unwatchLease: () => void = () => {};

	constructor(
		private readonly props: {
			readonly msg: DeliveredMessage;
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

	readonly release = (): void => {
		this.unwatchLease();
		this.cancelExtension();
	};

	private aThirdFromNow(): number {
		const { clock, lease } = this.props;
		return clock.monotonicNow() + extensionIntervalMs(lease.leaseMs);
	}

	private schedule(): void {
		const { clock } = this.props;
		const remainingMs = Math.ceil(
			Math.max(0, this.dueAtMs - clock.monotonicNow()),
		);
		this.cancelExtension = clock.after(remainingMs, () => {
			this.dueAtMs = this.aThirdFromNow();
			this.schedule();
			if (!this.extending) void this.extend();
		});
	}

	private async extend(): Promise<void> {
		this.extending = true;
		try {
			if ((await this.props.msg.extend()) === "fenced") this.release();
		} catch (error) {
			this.props.refused(error);
		} finally {
			this.extending = false;
		}
	}
}
