import {
	CancelTimer,
	Clock,
	EventId,
	PublishRefusedError,
	PublishRefusedReason,
} from "@joaofnds/flume";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { infoField } from "./info-field";
import { UnsupportedEvictionPolicyError } from "./unsupported-eviction-policy-error";

export const MEMORY_READ_INTERVAL_MS = 1_000;
const MEMORY_THRESHOLD = 0.9;

interface MemoryReading {
	readonly usedBytes: number;
	readonly maxBytes: number;
	readonly policy: string;
}

/**
 * Reads the server's memory once a second, so emits refuse while it holds
 * 90% of maxmemory or more, or runs an `allkeys-*` policy. A failed read
 * keeps the last reading, since the connection's own events report why.
 */
export class RedisMemoryGuard {
	private refusal?: PublishRefusedReason;
	private running?: object;
	private cancelRead?: CancelTimer;

	constructor(
		private readonly read: () => Promise<string>,
		private readonly clock: Clock,
		private readonly probe: GuardedBrokerProbe,
	) {}

	async start(signal: AbortSignal): Promise<void> {
		const reading = readingOf(await this.read());
		if (isEvicting(reading.policy))
			throw new UnsupportedEvictionPolicyError(reading.policy);
		if (reading.maxBytes === 0) this.probe.memoryUnbounded();
		this.refusal = refusalOf(reading);

		if (signal.aborted) return;
		const running = {};
		this.running = running;
		this.schedule(running);
	}

	stop(): void {
		this.running = undefined;
		this.cancelRead?.();
		this.cancelRead = undefined;
	}

	refuse(eventId: EventId): void {
		if (this.refusal !== undefined)
			throw new PublishRefusedError(this.refusal, eventId);
	}

	private schedule(running: object): void {
		this.cancelRead = this.clock.after(MEMORY_READ_INTERVAL_MS, () => {
			void this.observe(running);
		});
	}

	private async observe(running: object): Promise<void> {
		try {
			this.refusal = refusalOf(readingOf(await this.read()));
		} catch {}
		if (this.running === running) this.schedule(running);
	}
}

function readingOf(info: string): MemoryReading {
	return {
		usedBytes: Number(infoField(info, "used_memory")),
		maxBytes: Number(infoField(info, "maxmemory")),
		policy: infoField(info, "maxmemory_policy") ?? "",
	};
}

function isEvicting(policy: string): boolean {
	return policy.startsWith("allkeys-");
}

function refusalOf(reading: MemoryReading): PublishRefusedReason | undefined {
	if (isEvicting(reading.policy)) return "eviction-policy";
	if (
		reading.maxBytes > 0 &&
		reading.usedBytes >= reading.maxBytes * MEMORY_THRESHOLD
	)
		return "memory";
	return undefined;
}
