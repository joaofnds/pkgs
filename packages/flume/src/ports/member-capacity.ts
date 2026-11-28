import { DeliveryAdmissionError } from "./delivery-admission-error";

import { observeSafely } from "./observe-safely";

interface WaitingPull {
	readonly limit: number;
	readonly frameBytes: number;
	readonly give: (count: number) => void;
	readonly deny: (error: unknown) => void;
}

export class MemberCapacity {
	bindings = 0;
	private stalledHosts = 0;
	private readonly observers = new Map<
		AbortSignal,
		(stalled: boolean) => void
	>();
	charged = 0;
	bytes = 0;
	readonly waiting = new Map<AbortSignal, WaitingPull>();
	constructor(readonly slots: number) {}

	get stalled() {
		return this.stalledHosts === this.slots;
	}

	changeStalled(change: 1 | -1): void {
		const wasStalled = this.stalled;
		this.stalledHosts += change;
		if (wasStalled === this.stalled) return;
		for (const [signal, listener] of [...this.observers]) {
			if (this.observers.get(signal) === listener)
				observeSafely(() => listener(this.stalled));
		}
	}

	observe(
		signal: AbortSignal,
		listener: (stalled: boolean) => void,
	): () => void {
		signal.throwIfAborted();
		if (this.observers.has(signal))
			throw new DeliveryAdmissionError("capacity");
		this.observers.set(signal, listener);
		observeSafely(() => listener(this.stalled));
		return () => {
			if (this.observers.get(signal) === listener)
				this.observers.delete(signal);
		};
	}

	detach(signal: AbortSignal): void {
		this.observers.delete(signal);
	}

	serve(): void {
		for (const [signal, pull] of this.waiting) {
			const count = Math.min(pull.limit, this.slots - this.charged);
			if (count === 0) break;
			this.waiting.delete(signal);
			this.charged += count;
			this.bytes += count * pull.frameBytes;
			try {
				pull.give(count);
			} catch (error) {
				this.charged -= count;
				this.bytes -= count * pull.frameBytes;
				pull.deny(error);
			}
		}
	}
}
