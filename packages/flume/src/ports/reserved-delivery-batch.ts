import { deliverySchedulingMarginMs } from "../domain/delivery-settings";
import type { DeliveryBatch, DeliveryLimits } from "./delivery-admission";
import { DeliveryAdmissionError } from "./delivery-admission-error";
import {
	type DeliveryExecution,
	TrackedDeliveryExecution,
} from "./delivery-execution";
import type { RecoveryTime } from "./recovery/recovery-time";

export class ReservedDeliveryBatch implements DeliveryBatch {
	private remaining: number;
	readonly startedAt: number;

	constructor(
		readonly count: number,
		private readonly limits: Readonly<DeliveryLimits>,
		private readonly maxPullWaitMs: number,
		private readonly binding: AbortSignal,
		private readonly time: RecoveryTime,
		private readonly returnSlots: (count: number) => void,
		private readonly countStalled: (change: 1 | -1) => void,
	) {
		this.remaining = count;
		this.startedAt = time.now();
	}

	remainingPullWaitMs(): number {
		return Math.max(
			0,
			Math.floor(this.startedAt + this.maxPullWaitMs - this.time.now()),
		);
	}

	release(): void {
		const unused = this.remaining;
		this.remaining = 0;
		if (unused > 0) this.returnSlots(unused);
	}

	async run<T>(
		work: (execution: DeliveryExecution) => Promise<T>,
		session?: AbortSignal,
	): Promise<T> {
		if (this.remaining === 0) throw new DeliveryAdmissionError("capacity");
		this.remaining--;
		try {
			return await this.execute(work, session);
		} finally {
			this.returnSlots(1);
		}
	}

	private async execute<T>(
		work: (execution: DeliveryExecution) => Promise<T>,
		session?: AbortSignal,
	): Promise<T> {
		const { handlerTimeoutMs, leaseMs, settlementTimeoutMs } = this.limits;
		const settleBy =
			this.startedAt +
			leaseMs -
			deliverySchedulingMarginMs -
			settlementTimeoutMs;
		const arrived = this.time.now();
		const finishBy = arrived + handlerTimeoutMs;
		const deadline = new AbortController();
		const signals = [this.binding, deadline.signal];
		if (session) signals.push(session);
		const signal = AbortSignal.any(signals);
		const expire = () => deadline.abort(new DeliveryAdmissionError("deadline"));
		let handling = true;
		let stalled = false;
		const cancelled = () => {
			stalled = true;
			this.countStalled(1);
		};
		let cancelTimer: (() => void) | undefined;
		const handlerFinished = () => {
			if (!handling) return;
			handling = false;
			signal.removeEventListener("abort", cancelled);
			if (stalled) this.countStalled(-1);
			cancelTimer?.();
			if (this.time.now() >= finishBy) expire();
		};
		const assertCanSettle = () => {
			if (handling && this.time.now() >= finishBy) expire();
			signal.throwIfAborted();
			if (this.time.now() >= settleBy)
				throw new DeliveryAdmissionError("lease");
		};
		try {
			signal.throwIfAborted();
			if (finishBy >= settleBy) throw new DeliveryAdmissionError("lease");
			signal.addEventListener("abort", cancelled, { once: true });
			cancelTimer = this.time.after(handlerTimeoutMs, expire);
			return await work(
				new TrackedDeliveryExecution(
					{
						signal,
						now: () => this.time.now(),
						assertCanSettle,
						assertCanInvoke: () => {
							if (!handling) throw new DeliveryAdmissionError("closed");
							assertCanSettle();
						},
					},
					handlerFinished,
				),
			);
		} finally {
			handlerFinished();
		}
	}
}
