import {
	CancelTimer,
	Clock,
	EmittedEvent,
	MemoryUse,
	PublishRefusedError,
	PublishRefusedReason,
} from "@joaofnds/flume";

import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { InfoReply } from "./info-reply";
import { UnreadableMemoryInfoError } from "./unreadable-memory-info-error";
import { UnsupportedEvictionPolicyError } from "./unsupported-eviction-policy-error";

const MEMORY_READ_INTERVAL_MS = 1_000;
const MEMORY_THRESHOLD = 0.9;

type Admission = "admitted" | PublishRefusedReason;

interface MemoryReading {
	readonly usedBytes: number;
	readonly maxBytes: number | "unbounded";
	readonly policy: string;
	readonly loading: boolean;
}

export class RedisMemoryGuard {
	private admission: Admission = "admitted";
	private use?: MemoryUse;
	private unknown = false;
	private running = new AbortController();
	private cancelRead?: CancelTimer;

	constructor(
		private readonly read: () => Promise<string>,
		private readonly clock: Clock,
		private readonly probe: GuardedBrokerProbe,
	) {}

	async start(signal: AbortSignal): Promise<void> {
		const reading = readingOf(await this.read());
		if (isEvicting(reading.policy)) {
			throw new UnsupportedEvictionPolicyError(reading.policy);
		}

		if (reading.maxBytes === "unbounded") this.probe.memoryUnbounded();

		this.settle(reading);
		if (signal.aborted) return;

		this.running = new AbortController();
		this.schedule(this.running.signal);
	}

	stop(): void {
		this.running.abort();
		this.cancelRead?.();
	}

	get memory(): MemoryUse | undefined {
		return this.use;
	}

	requireAdmission(event: EmittedEvent): void {
		if (this.admission !== "admitted") {
			throw new PublishRefusedError(this.admission, event);
		}
	}

	private settle(reading: MemoryReading): void {
		this.admission = admissionUnder(reading);
		this.use = { usedBytes: reading.usedBytes, maxBytes: reading.maxBytes };
	}

	private schedule(stopped: AbortSignal): void {
		this.cancelRead = this.clock.after(MEMORY_READ_INTERVAL_MS, () => {
			void this.observe(stopped);
		});
	}

	private async observe(stopped: AbortSignal): Promise<void> {
		try {
			const reading = readingOf(await this.read());

			this.unknown = false;
			if (!reading.loading) this.settle(reading);
		} catch (cause) {
			if (!stopped.aborted) this.reportUnknown(cause);
		}

		if (!stopped.aborted) this.schedule(stopped);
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
	const value = reply.maybeField(field);
	if (value === undefined || !/^\d+$/.test(value)) {
		throw new UnreadableMemoryInfoError(field);
	}

	return Number(value);
}

function maximumOf(reply: InfoReply): number | "unbounded" {
	const maxBytes = byteCount(reply, "maxmemory");
	if (maxBytes === 0) return "unbounded";

	return maxBytes;
}

function policyOf(reply: InfoReply): string {
	const policy = reply.maybeField("maxmemory_policy");
	if (policy === undefined || policy === "") {
		throw new UnreadableMemoryInfoError("maxmemory_policy");
	}

	return policy;
}

function loadingOf(reply: InfoReply): boolean {
	const loading = reply.maybeField("loading");
	if (loading !== "0" && loading !== "1") {
		throw new UnreadableMemoryInfoError("loading");
	}

	return loading === "1";
}

function isEvicting(policy: string): boolean {
	return policy.startsWith("allkeys-");
}

function admissionUnder(reading: MemoryReading): Admission {
	if (isEvicting(reading.policy)) return "eviction-policy";

	if (
		reading.maxBytes !== "unbounded" &&
		reading.usedBytes >= reading.maxBytes * MEMORY_THRESHOLD
	) {
		return "memory";
	}

	return "admitted";
}
