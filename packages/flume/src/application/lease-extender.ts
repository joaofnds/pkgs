import { extensionIntervalMs } from "../domain/lease-extension";
import { Deadline } from "../mechanism/deadline";
import { CancelTimer, Clock } from "../ports/clock";
import { DeliveredMessage } from "../ports/consumer";
import { GoverningTerms } from "./governing-terms";

export class LeaseExtender {
	private due: Deadline;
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
		this.due = this.nextDue();
	}

	hold(): void {
		this.schedule();
		this.unwatchLease = this.props.lease.onLeaseChange(() => {
			this.cancelExtension();
			this.due = new Deadline(this.props.clock, 0);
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

	private nextDue(): Deadline {
		const { clock, lease } = this.props;

		return new Deadline(clock, extensionIntervalMs(lease.leaseMs));
	}

	private schedule(): void {
		this.cancelExtension = this.due.onExpiry(() => {
			this.due = this.nextDue();
			this.schedule();

			if (!this.extending) void this.extend();
		});
	}

	private async extend(): Promise<void> {
		const copy = this.props.lastCopy();
		if (copy === this.fenced) return;

		this.extending = true;
		try {
			const hold = await copy.extend();
			if (hold === "fenced") this.fenced = copy;
		} catch (error) {
			this.props.refused(error);
		} finally {
			this.extending = false;
		}
	}
}
