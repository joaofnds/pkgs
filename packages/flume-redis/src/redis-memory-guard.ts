import {
	CancelTimer,
	Clock,
	EventId,
	MemoryUse,
	PublishRefusedError,
	PublishRefusedReason,
} from "@joaofnds/flume";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { InfoReply } from "./info-reply";
import { UnreadableMemoryInfoError } from "./unreadable-memory-info-error";
import { UnsupportedEvictionPolicyError } from "./unsupported-eviction-policy-error";

export const MEMORY_READ_INTERVAL_MS = 1_000;
const MEMORY_THRESHOLD = 0.9;

interface MemoryReading {
	readonly usedBytes: number;
	readonly maxBytes: number | "unbounded";
	readonly policy: string;
	readonly loading: boolean;
}

/**
 * Reads the server's memory once a second, so emits refuse while it holds
 * 90% of maxmemory or more, or runs an `allkeys-*` policy. A failed read,
 * or one whose memory figures do not parse, keeps the last reading, since the
 * server's own OOM refusal still stands behind it. So does a read taken while
 * the server loads its dataset, whose memory climbs from near nothing until
 * the load ends.
 */
export class RedisMemoryGuard {
	private refusal?: PublishRefusedReason;
	private use?: MemoryUse;
	private unknown = false;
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

		if (reading.maxBytes === "unbounded") this.probe.memoryUnbounded();
		this.settle(reading);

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

	get memory(): MemoryUse | undefined {
		return this.use;
	}

	refuse(eventId: EventId): void {
		if (this.refusal !== undefined)
			throw new PublishRefusedError(this.refusal, eventId);
	}

	private settle(reading: MemoryReading): void {
		this.refusal = refusalOf(reading);
		this.use = { usedBytes: reading.usedBytes, maxBytes: reading.maxBytes };
	}

	private schedule(running: object): void {
		this.cancelRead = this.clock.after(MEMORY_READ_INTERVAL_MS, () => {
			void this.observe(running);
		});
	}

	private async observe(running: object): Promise<void> {
		try {
			const reading = readingOf(await this.read());

			this.unknown = false;
			if (!reading.loading) this.settle(reading);
		} catch (cause) {
			if (this.running === running) this.reportUnknown(cause);
		}
		if (this.running === running) this.schedule(running);
	}

	private reportUnknown(cause: unknown): void {
		if (!this.unknown) this.probe.memoryUnknown(cause);
		this.unknown = true;
	}
}

function readingOf(info: string): MemoryReading {
	const reply = new InfoReply(info);

	return {
		usedBytes: byteCount(reply, "used_memory"),
		maxBytes: maximumOf(reply),
		policy: policyOf(reply),
		loading: loadingOf(reply),
	};
}

function byteCount(reply: InfoReply, field: string): number {
	const value = reply.field(field);
	if (value === undefined || !/^\d+$/.test(value))
		throw new UnreadableMemoryInfoError(field);

	return Number(value);
}

function maximumOf(reply: InfoReply): number | "unbounded" {
	const maxBytes = byteCount(reply, "maxmemory");
	if (maxBytes === 0) return "unbounded";

	return maxBytes;
}

function policyOf(reply: InfoReply): string {
	const policy = reply.field("maxmemory_policy");
	if (policy === undefined || policy === "")
		throw new UnreadableMemoryInfoError("maxmemory_policy");

	return policy;
}

function loadingOf(reply: InfoReply): boolean {
	const loading = reply.field("loading");
	if (loading !== "0" && loading !== "1")
		throw new UnreadableMemoryInfoError("loading");

	return loading === "1";
}

function isEvicting(policy: string): boolean {
	return policy.startsWith("allkeys-");
}

function refusalOf(reading: MemoryReading): PublishRefusedReason | undefined {
	if (isEvicting(reading.policy)) return "eviction-policy";

	if (
		reading.maxBytes !== "unbounded" &&
		reading.usedBytes >= reading.maxBytes * MEMORY_THRESHOLD
	)
		return "memory";

	return undefined;
}
