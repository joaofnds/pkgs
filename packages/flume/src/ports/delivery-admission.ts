import { deliveryPullWindowMs } from "../domain/delivery-settings";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { optionBag } from "../domain/option-bag";
import { DeliveryAdmissionError } from "./delivery-admission-error";
import type { DeliveryExecution } from "./delivery-execution";
import { MemberCapacity } from "./member-capacity";
import { RecoveryTime, systemRecoveryTime } from "./recovery/recovery-time";
import { ReservedDeliveryBatch } from "./reserved-delivery-batch";

const maxMembers = 256;

export interface DeliveryLimits {
	readonly slots: number;
	readonly handlerTimeoutMs: number;
	readonly settlementTimeoutMs: number;
	readonly leaseMs: number;
	readonly frameBytes: number;
}

export interface DeliveryBatch {
	readonly count: number;
	readonly startedAt: number;
	remainingPullWaitMs(): number;
	run<T>(
		work: (execution: DeliveryExecution) => Promise<T>,
		session?: AbortSignal,
	): Promise<T>;
	/** Return unfilled positions when the native pull can no longer deliver them. */
	release(): void;
}

export interface DeliveryBinding {
	readonly stalled: boolean;
	observeStall(listener: (stalled: boolean) => void): () => void;
	readonly maxPullWaitMs: number;
	reserve(maxCount: number): Promise<DeliveryBatch>;
	close(): void;
}

const limitFields = [
	"slots",
	"handlerTimeoutMs",
	"settlementTimeoutMs",
	"leaseMs",
	"frameBytes",
] as const;

function validate(input: DeliveryLimits) {
	const fields = optionBag(input, "delivery", limitFields);
	const integer = (
		key: keyof DeliveryLimits,
		low: number,
		high: number,
		unit: string,
	): number => {
		const value = fields[key];
		if (
			typeof value !== "number" ||
			!Number.isSafeInteger(value) ||
			value < low ||
			value > high
		)
			throw new InvalidFlumeConfigurationError(
				`delivery.${key}`,
				`an integer from ${low} through ${high} ${unit}`,
			);
		return value;
	};
	const slots = integer("slots", 1, 16, "slots");
	const leaseMs = integer("leaseMs", 15_000, 120_000, "ms");
	const handlerTimeoutMs = integer("handlerTimeoutMs", 1, leaseMs, "ms");
	const settlementTimeoutMs = integer("settlementTimeoutMs", 100, 10_000, "ms");
	const frameBytes = integer(
		"frameBytes",
		1,
		Math.floor(Number.MAX_SAFE_INTEGER / (maxMembers * slots)),
		"bytes",
	);
	const limits = Object.freeze({
		slots,
		handlerTimeoutMs,
		settlementTimeoutMs,
		leaseMs,
		frameBytes,
	});
	const maxPullWaitMs = deliveryPullWindowMs(
		leaseMs,
		handlerTimeoutMs,
		settlementTimeoutMs,
	);
	if (maxPullWaitMs < 1)
		throw new InvalidFlumeConfigurationError(
			"delivery.leaseMs",
			"longer than handler and settlement deadlines plus the 5000 ms margin and native pull time",
		);
	return { limits, maxPullWaitMs };
}

/** One application replica shares capacity for each logical member across broker and worker replacement. */
export class DeliveryAdmission {
	static readonly shared = new DeliveryAdmission();
	private readonly members = new Map<string, MemberCapacity>();
	private bindings = 0;

	constructor(private readonly time: RecoveryTime = systemRecoveryTime) {}

	bind(key: string, input: DeliveryLimits): DeliveryBinding {
		// A serialized logical member contains at most four escaped 128-byte address parts.
		if (typeof key !== "string" || key.length === 0 || key.length > 4096)
			throw new InvalidFlumeConfigurationError(
				"delivery.member",
				"a nonempty logical member key of at most 4096 characters",
			);
		const { limits, maxPullWaitMs } = validate(input);
		const current = this.members.get(key);
		if (
			this.bindings >= maxMembers ||
			(!current && this.members.size >= maxMembers)
		)
			throw new DeliveryAdmissionError("capacity");
		const member = current ?? new MemberCapacity(limits.slots);
		if (member.slots !== limits.slots)
			throw new DeliveryAdmissionError("policy");
		this.members.set(key, member);
		this.bindings++;
		member.bindings++;
		const closing = new AbortController();
		const forgetIdle = () => {
			if (member.bindings === 0 && member.charged === 0)
				this.members.delete(key);
		};
		const returnSlots = (count: number) => {
			member.charged -= count;
			member.bytes -= count * limits.frameBytes;
			member.serve();
			forgetIdle();
		};
		return {
			get stalled() {
				return member.stalled;
			},
			observeStall: (listener) => member.observe(closing.signal, listener),
			maxPullWaitMs,
			reserve: async (maxCount) => {
				closing.signal.throwIfAborted();
				if (!Number.isSafeInteger(maxCount) || maxCount < 1)
					throw new InvalidFlumeConfigurationError(
						"delivery.pullCount",
						"a positive safe integer",
					);
				if (member.waiting.has(closing.signal))
					throw new DeliveryAdmissionError("pending");
				return new Promise<DeliveryBatch>((resolve, reject) => {
					member.waiting.set(closing.signal, {
						limit: maxCount,
						frameBytes: limits.frameBytes,
						give: (count) =>
							resolve(
								new ReservedDeliveryBatch(
									count,
									limits,
									maxPullWaitMs,
									closing.signal,
									this.time,
									returnSlots,
									(delta) => member.changeStalled(delta),
								),
							),
						deny: reject,
					});
					member.serve();
				});
			},
			close: () => {
				if (closing.signal.aborted) return;
				const reason = new DeliveryAdmissionError("closed");
				member.waiting.get(closing.signal)?.deny(reason);
				member.waiting.delete(closing.signal);
				member.detach(closing.signal);
				closing.abort(reason);
				member.bindings--;
				this.bindings--;
				forgetIdle();
			},
		};
	}

	snapshot() {
		let slots = 0,
			bytes = 0,
			waiters = 0;
		for (const member of this.members.values()) {
			slots += member.charged;
			bytes += member.bytes;
			waiters += member.waiting.size;
		}
		return {
			members: this.members.size,
			bindings: this.bindings,
			slots,
			bytes,
			waiters,
		};
	}
}
