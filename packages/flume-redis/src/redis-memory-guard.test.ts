import { beforeEach, describe, expect, it } from "bun:test";
import { EventId, PublishRefusedError } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import {
	MEMORY_READ_INTERVAL_MS,
	RedisMemoryGuard,
} from "./redis-memory-guard";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { UnreadableMemoryInfoError } from "./unreadable-memory-info-error";
import { UnsupportedEvictionPolicyError } from "./unsupported-eviction-policy-error";

const eventId = new EventId({ producer: "billing", value: "e-1" });

function infoMemory({
	used,
	max,
	policy = "noeviction",
	loading = 0,
}: {
	readonly used: number;
	readonly max: number;
	readonly policy?: string;
	readonly loading?: number;
}): string {
	return [
		"# Memory",
		`used_memory:${used}`,
		`maxmemory:${max}`,
		`maxmemory_policy:${policy}`,
		"",
		"# Persistence",
		`loading:${loading}`,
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
	let reply: string | Error | Promise<string>;
	let reads: number;
	let guard: RedisMemoryGuard;

	beforeEach(() => {
		clock = new FakeClock();
		probe = new RecordingBrokerProbe();
		reply = infoMemory({ used: 100, max: 1_000 });
		reads = 0;
		guard = new RedisMemoryGuard(
			async () => {
				reads += 1;
				if (reply instanceof Error) throw reply;
				return await reply;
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
		reply = infoMemory({ used: 899, max: 1_000 });

		await guard.start(new AbortController().signal);

		expect(refusalOf(guard)).toBe("admitted");
	});

	it("refuses emits with reason memory from the read at start at 90% of maxmemory", async () => {
		reply = infoMemory({ used: 900, max: 1_000 });

		await guard.start(new AbortController().signal);

		expect(refusalOf(guard)).toEqual(refused("memory"));
	});

	it("refuses emits with reason memory from the first read after memory reaches 90%, and admits them again once it falls", async () => {
		await guard.start(new AbortController().signal);

		reply = infoMemory({ used: 950, max: 1_000 });
		await tick();
		const high = refusalOf(guard);
		reply = infoMemory({ used: 500, max: 1_000 });
		await tick();

		expect({ high, low: refusalOf(guard) }).toEqual({
			high: refused("memory"),
			low: "admitted",
		});
	});

	it("refuses emits with reason eviction-policy while a read finds an allkeys policy", async () => {
		await guard.start(new AbortController().signal);

		reply = infoMemory({ used: 100, max: 1_000, policy: "allkeys-lru" });
		await tick();

		expect(refusalOf(guard)).toEqual(refused("eviction-policy"));
	});

	it.each(["allkeys-lru", "allkeys-lfu", "allkeys-random"])(
		"refuses to start under the %s policy",
		async (policy) => {
			reply = infoMemory({ used: 100, max: 1_000, policy });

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
			reply = infoMemory({ used: 100, max: 1_000, policy });

			await guard.start(new AbortController().signal);

			expect(refusalOf(guard)).toBe("admitted");
		},
	);

	it("warns once at start that memory is unbounded when the server has no maxmemory", async () => {
		reply = infoMemory({ used: 100, max: 0 });

		await guard.start(new AbortController().signal);
		await tick();

		expect(probe.memoryUnboundedCalls).toBe(1);
	});

	it("admits emits when the server has no maxmemory", async () => {
		reply = infoMemory({ used: 100, max: 0 });

		await guard.start(new AbortController().signal);

		expect(refusalOf(guard)).toBe("admitted");
	});

	it("shows its memory use as unbounded when the server has no maxmemory", async () => {
		reply = infoMemory({ used: 100, max: 0 });

		await guard.start(new AbortController().signal);

		expect(guard.memory).toEqual({ usedBytes: 100, maxBytes: "unbounded" });
	});

	it.each([
		{
			report: "lacks used_memory",
			field: "used_memory",
			info: "# Memory\r\nmaxmemory:1000\r\nmaxmemory_policy:noeviction\r\n",
		},
		{
			report: "lacks maxmemory",
			field: "maxmemory",
			info: "# Memory\r\nused_memory:100\r\nmaxmemory_policy:noeviction\r\n",
		},
		{
			report: "lacks maxmemory_policy",
			field: "maxmemory_policy",
			info: "# Memory\r\nused_memory:100\r\nmaxmemory:1000\r\n",
		},
		{
			report: "lacks loading",
			field: "loading",
			info: "# Memory\r\nused_memory:100\r\nmaxmemory:1000\r\nmaxmemory_policy:noeviction\r\n",
		},
		{
			report: "gives used_memory as no number",
			field: "used_memory",
			info: infoMemory({ used: Number.NaN, max: 1_000 }),
		},
		{
			report: "gives maxmemory empty",
			field: "maxmemory",
			info: "# Memory\r\nused_memory:100\r\nmaxmemory:\r\nmaxmemory_policy:noeviction\r\n",
		},
	])(
		"refuses to start when the server's memory report $report",
		async ({ field, info }) => {
			reply = info;

			const refusal = await guard
				.start(new AbortController().signal)
				.catch((cause: unknown) => cause);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: UnreadableMemoryInfoError,
					field,
				}),
			);
		},
	);

	it("shows the memory use of its last read", async () => {
		await guard.start(new AbortController().signal);

		reply = infoMemory({ used: 250, max: 1_000 });
		await tick();

		expect(guard.memory).toEqual({ usedBytes: 250, maxBytes: 1_000 });
	});

	it("keeps showing the memory use of the last reading while the server loads its dataset", async () => {
		reply = infoMemory({ used: 250, max: 1_000 });
		await guard.start(new AbortController().signal);

		reply = infoMemory({
			used: 10,
			max: 1_000,
			policy: "noeviction",
			loading: 1,
		});
		await tick();

		expect(guard.memory).toEqual({ usedBytes: 250, maxBytes: 1_000 });
	});

	it("keeps the last reading while the server loads its dataset", async () => {
		reply = infoMemory({ used: 950, max: 1_000 });
		await guard.start(new AbortController().signal);

		reply = infoMemory({
			used: 100,
			max: 1_000,
			policy: "noeviction",
			loading: 1,
		});
		await tick();
		const whileLoading = refusalOf(guard);
		reply = infoMemory({ used: 100, max: 1_000 });
		await tick();

		expect({ whileLoading, loaded: refusalOf(guard) }).toEqual({
			whileLoading: refused("memory"),
			loaded: "admitted",
		});
	});

	it("keeps the last reading when a read finds no readable memory figures", async () => {
		reply = infoMemory({ used: 950, max: 1_000 });
		await guard.start(new AbortController().signal);

		reply = "# Memory\r\nmaxmemory_policy:noeviction\r\n";
		await tick();

		expect(refusalOf(guard)).toEqual(refused("memory"));
	});

	it("keeps the last reading when a read fails", async () => {
		reply = infoMemory({ used: 950, max: 1_000 });
		await guard.start(new AbortController().signal);

		reply = new Error("connection lost");
		await tick();
		const afterFailure = refusalOf(guard);
		reply = infoMemory({ used: 100, max: 1_000 });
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

	it("schedules no read once it stops while a read is still answering", async () => {
		await guard.start(new AbortController().signal);
		const answer = Promise.withResolvers<string>();
		reply = answer.promise;
		await tick();

		guard.stop();
		answer.resolve(infoMemory({ used: 100, max: 1_000 }));
		await tick();

		expect({ reads, pending: clock.pendingTimers }).toEqual({
			reads: 2,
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
