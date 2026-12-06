import { beforeEach, describe, expect, it } from "bun:test";
import { EventId, PublishRefusedError } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import {
	MEMORY_READ_INTERVAL_MS,
	RedisMemoryGuard,
} from "./redis-memory-guard";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { UnsupportedEvictionPolicyError } from "./unsupported-eviction-policy-error";

const eventId = new EventId({ producer: "billing", value: "e-1" });

function infoMemory(used: number, max: number, policy = "noeviction"): string {
	return [
		"# Memory",
		`used_memory:${used}`,
		`maxmemory:${max}`,
		`maxmemory_policy:${policy}`,
		"",
	].join("\r\n");
}

function refusalOf(guard: RedisMemoryGuard): unknown {
	try {
		guard.refuse(eventId);
		return "admitted";
	} catch (refusal) {
		return refusal;
	}
}

function refused(reason: string): unknown {
	return expect.objectContaining({
		constructor: PublishRefusedError,
		reason,
		eventId,
	});
}

describe(RedisMemoryGuard, () => {
	let clock: FakeClock;
	let probe: RecordingBrokerProbe;
	let reply: string | Error;
	let reads: number;
	let guard: RedisMemoryGuard;

	beforeEach(() => {
		clock = new FakeClock();
		probe = new RecordingBrokerProbe();
		reply = infoMemory(100, 1_000);
		reads = 0;
		guard = new RedisMemoryGuard(
			async () => {
				reads += 1;
				if (reply instanceof Error) throw reply;
				return reply;
			},
			clock,
			new GuardedBrokerProbe(probe),
		);
	});

	async function tick(): Promise<void> {
		clock.advance(MEMORY_READ_INTERVAL_MS);
		for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
	}

	it("admits emits while memory stays under 90% of maxmemory", async () => {
		reply = infoMemory(899, 1_000);

		await guard.start(new AbortController().signal);

		expect(refusalOf(guard)).toBe("admitted");
	});

	it("refuses emits with reason memory from the read at start at 90% of maxmemory", async () => {
		reply = infoMemory(900, 1_000);

		await guard.start(new AbortController().signal);

		expect(refusalOf(guard)).toEqual(refused("memory"));
	});

	it("refuses emits with reason memory from the first read after memory reaches 90%, and admits them again once it falls", async () => {
		await guard.start(new AbortController().signal);

		reply = infoMemory(950, 1_000);
		await tick();
		const high = refusalOf(guard);
		reply = infoMemory(500, 1_000);
		await tick();

		expect({ high, low: refusalOf(guard) }).toEqual({
			high: refused("memory"),
			low: "admitted",
		});
	});

	it("refuses emits with reason eviction-policy while a read finds an allkeys policy", async () => {
		await guard.start(new AbortController().signal);

		reply = infoMemory(100, 1_000, "allkeys-lru");
		await tick();

		expect(refusalOf(guard)).toEqual(refused("eviction-policy"));
	});

	it.each(["allkeys-lru", "allkeys-lfu", "allkeys-random"])(
		"refuses to start under the %s policy",
		async (policy) => {
			reply = infoMemory(100, 1_000, policy);

			const refusal = await guard
				.start(new AbortController().signal)
				.catch((cause: unknown) => cause);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: UnsupportedEvictionPolicyError,
					policy,
				}),
			);
		},
	);

	it.each(["noeviction", "volatile-lru", "volatile-ttl"])(
		"starts under the %s policy",
		async (policy) => {
			reply = infoMemory(100, 1_000, policy);

			await guard.start(new AbortController().signal);

			expect(refusalOf(guard)).toBe("admitted");
		},
	);

	it("warns once at start that memory is unbounded when the server has no maxmemory", async () => {
		reply = infoMemory(100, 0);

		await guard.start(new AbortController().signal);
		await tick();

		expect({
			unbounded: probe.memoryUnboundedCalls,
			admitted: refusalOf(guard),
		}).toEqual({ unbounded: 1, admitted: "admitted" });
	});

	it("keeps the last reading when a read fails", async () => {
		reply = infoMemory(950, 1_000);
		await guard.start(new AbortController().signal);

		reply = new Error("connection lost");
		await tick();
		const afterFailure = refusalOf(guard);
		reply = infoMemory(100, 1_000);
		await tick();

		expect({ afterFailure, recovered: refusalOf(guard) }).toEqual({
			afterFailure: refused("memory"),
			recovered: "admitted",
		});
	});

	it("reads once a second until it stops", async () => {
		await guard.start(new AbortController().signal);
		await tick();
		await tick();

		guard.stop();
		await tick();

		expect({ reads, pending: clock.pendingTimers }).toEqual({
			reads: 3,
			pending: 0,
		});
	});

	it("schedules no read when its start was aborted", async () => {
		const aborting = new AbortController();
		const starting = guard.start(aborting.signal);
		aborting.abort();
		await starting;

		expect(clock.pendingTimers).toBe(0);
	});
});
