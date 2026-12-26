import { beforeEach, describe, expect, it } from "bun:test";

import { EmittedEvent, EventId, Topic } from "@joaofnds/flume";
import { nextTurn, rejectionOf } from "@joaofnds/flume-test-support";
import { FakeClock } from "@joaofnds/flume/testing";

import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { RedisMemoryGuard } from "./redis-memory-guard";
import { infoMemory } from "./test-support/info-memory";
import { nextMemoryRead } from "./test-support/next-memory-read";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { refusalOf } from "./test-support/refusal-of";
import { refusedEmit } from "./test-support/refused-emit";
import { SpyMemoryInfo } from "./test-support/spy-memory-info";
import { UnreadableMemoryInfoError } from "./unreadable-memory-info-error";
import { UnsupportedEvictionPolicyError } from "./unsupported-eviction-policy-error";

const unaborted = new AbortController().signal;
const event: EmittedEvent = {
	topic: new Topic("orders"),
	eventId: new EventId({ producer: "billing", value: "e-1" }),
};

describe(RedisMemoryGuard, () => {
	let clock: FakeClock;
	let probe: RecordingBrokerProbe;
	let info: SpyMemoryInfo;
	let guard: RedisMemoryGuard;

	beforeEach(() => {
		clock = new FakeClock();
		probe = new RecordingBrokerProbe();
		info = new SpyMemoryInfo();
		guard = new RedisMemoryGuard(
			info.read,
			clock,
			new GuardedBrokerProbe(probe),
		);
	});

	it("admits emits while memory stays under 90% of maxmemory", async () => {
		info.answer(infoMemory({ used: 899, max: 1_000 }));

		await guard.start(unaborted);

		expect(refusalOf(guard, event)).toBe("admitted");
	});

	it("refuses emits with reason memory from the read at start at 90% of maxmemory", async () => {
		info.answer(infoMemory({ used: 900, max: 1_000 }));

		await guard.start(unaborted);

		expect(refusalOf(guard, event)).toEqual(refusedEmit("memory", event));
	});

	it("refuses emits with reason memory from the first read after memory reaches 90%", async () => {
		await guard.start(unaborted);

		info.answer(infoMemory({ used: 900, max: 1_000 }));
		await nextMemoryRead(clock);

		expect(refusalOf(guard, event)).toEqual(refusedEmit("memory", event));
	});

	it("admits emits again from the first read after memory falls below 90%", async () => {
		info.answer(infoMemory({ used: 900, max: 1_000 }));
		await guard.start(unaborted);

		info.answer(infoMemory({ used: 899, max: 1_000 }));
		await nextMemoryRead(clock);

		expect(refusalOf(guard, event)).toBe("admitted");
	});

	it("refuses emits with reason eviction-policy while a read finds an allkeys policy", async () => {
		await guard.start(unaborted);

		info.answer(infoMemory({ used: 100, max: 1_000, policy: "allkeys-lru" }));
		await nextMemoryRead(clock);

		expect(refusalOf(guard, event)).toEqual(
			refusedEmit("eviction-policy", event),
		);
	});

	it.each(["noeviction", "volatile-lru", "volatile-ttl"])(
		"starts under the %s policy",
		async (policy) => {
			info.answer(infoMemory({ used: 100, max: 1_000, policy }));

			await guard.start(unaborted);

			expect(refusalOf(guard, event)).toBe("admitted");
		},
	);

	it("shows the memory use of its last read", async () => {
		await guard.start(unaborted);

		info.answer(infoMemory({ used: 250, max: 1_000 }));
		await nextMemoryRead(clock);

		expect(guard.memory).toEqual({ usedBytes: 250, maxBytes: 1_000 });
	});

	it("reports a failed read once until a read succeeds", async () => {
		await guard.start(unaborted);

		info.refuse(new Error("NOPERM info"));
		await nextMemoryRead(clock);
		await nextMemoryRead(clock);
		info.answer(infoMemory({ used: 100, max: 1_000 }));
		await nextMemoryRead(clock);
		info.refuse(new Error("connection lost"));
		await nextMemoryRead(clock);

		expect(probe.memoryUnknownCauses.map(({ message }) => message)).toEqual([
			"NOPERM info",
			"connection lost",
		]);
	});

	it("reports a read that finds no readable memory figures", async () => {
		await guard.start(unaborted);

		info.answer("# Memory\r\nmaxmemory_policy:noeviction\r\n");
		await nextMemoryRead(clock);

		expect(probe.memoryUnknownCauses).toEqual([
			expect.objectContaining({ name: "UnreadableMemoryInfoError" }),
		]);
	});

	it("reports no failure of a read it stopped waiting for", async () => {
		await guard.start(unaborted);
		const answer = info.hold();
		await nextMemoryRead(clock);

		guard.stop();
		answer.reject(new Error("connection closed"));
		await nextMemoryRead(clock);

		expect(probe.memoryUnknownCauses).toEqual([]);
	});

	it("reads again once a second has passed", async () => {
		await guard.start(unaborted);
		clock.advance(999);
		await nextTurn();
		const withinTheSecond = info.reads;

		clock.advance(1);
		await nextTurn();

		expect({ withinTheSecond, afterIt: info.reads }).toEqual({
			withinTheSecond: 1,
			afterIt: 2,
		});
	});

	it("reads no more once it stops", async () => {
		await guard.start(unaborted);

		guard.stop();
		await nextMemoryRead(clock);

		expect({ reads: info.reads, pending: clock.pendingTimers }).toEqual({
			reads: 1,
			pending: 0,
		});
	});

	it("schedules no read once it stops while a read is still answering", async () => {
		await guard.start(unaborted);
		const answer = info.hold();
		await nextMemoryRead(clock);

		guard.stop();
		answer.resolve(infoMemory({ used: 100, max: 1_000 }));
		await nextMemoryRead(clock);

		expect({ reads: info.reads, pending: clock.pendingTimers }).toEqual({
			reads: 2,
			pending: 0,
		});
	});

	describe("while the server loads its dataset", () => {
		const loading = infoMemory({
			used: 10,
			max: 1_000,
			policy: "noeviction",
			loading: 1,
		});

		beforeEach(async () => {
			info.answer(infoMemory({ used: 950, max: 1_000 }));
			await guard.start(unaborted);
			info.answer(loading);
			await nextMemoryRead(clock);
		});

		it("shows the memory use of the last reading", () => {
			expect(guard.memory).toEqual({ usedBytes: 950, maxBytes: 1_000 });
		});

		it("refuses emits by the last reading", () => {
			expect(refusalOf(guard, event)).toEqual(refusedEmit("memory", event));
		});

		it("admits emits again from the first read after the load that finds room", async () => {
			info.answer(infoMemory({ used: 10, max: 1_000 }));
			await nextMemoryRead(clock);

			expect(refusalOf(guard, event)).toBe("admitted");
		});
	});

	describe("when the server has no maxmemory", () => {
		it("warns once at start that memory is unbounded", async () => {
			info.answer(infoMemory({ used: 100, max: 0 }));

			await guard.start(unaborted);
			await nextMemoryRead(clock);

			expect(probe.memoryUnboundedCalls).toBe(1);
		});

		it("admits emits", async () => {
			info.answer(infoMemory({ used: 100, max: 0 }));

			await guard.start(unaborted);

			expect(refusalOf(guard, event)).toBe("admitted");
		});

		it("shows its memory use as unbounded", async () => {
			info.answer(infoMemory({ used: 100, max: 0 }));

			await guard.start(unaborted);

			expect(guard.memory).toEqual({ usedBytes: 100, maxBytes: "unbounded" });
		});
	});

	describe("when a read finds no readable memory figures", () => {
		it("keeps the last reading", async () => {
			info.answer(infoMemory({ used: 950, max: 1_000 }));
			await guard.start(unaborted);

			info.answer("# Memory\r\nmaxmemory_policy:noeviction\r\n");
			await nextMemoryRead(clock);

			expect(refusalOf(guard, event)).toEqual(refusedEmit("memory", event));
		});
	});

	describe("when a read fails", () => {
		beforeEach(async () => {
			info.answer(infoMemory({ used: 950, max: 1_000 }));
			await guard.start(unaborted);
			info.refuse(new Error("connection lost"));
			await nextMemoryRead(clock);
		});

		it("refuses emits by the last reading", () => {
			expect(refusalOf(guard, event)).toEqual(refusedEmit("memory", event));
		});

		it("admits emits again from the next read that finds room", async () => {
			info.answer(infoMemory({ used: 100, max: 1_000 }));
			await nextMemoryRead(clock);

			expect(refusalOf(guard, event)).toBe("admitted");
		});
	});

	describe("when its start was aborted", () => {
		it("schedules no read", async () => {
			const aborting = new AbortController();
			const starting = guard.start(aborting.signal);

			aborting.abort();
			await starting;

			expect(clock.pendingTimers).toBe(0);
		});
	});

	describe("when the server may evict topics", () => {
		it.each(["allkeys-lru", "allkeys-lfu", "allkeys-random"])(
			"refuses to start under the %s policy",
			async (policy) => {
				info.answer(infoMemory({ used: 100, max: 1_000, policy }));

				const refusal = await rejectionOf(guard.start(unaborted));

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: UnsupportedEvictionPolicyError,
						policy,
					}),
				);
			},
		);
	});

	describe("when the server's memory report is unreadable", () => {
		it.each([
			{
				report: "lacks used_memory",
				field: "used_memory",
				answer: "# Memory\r\nmaxmemory:1000\r\nmaxmemory_policy:noeviction\r\n",
			},
			{
				report: "lacks maxmemory",
				field: "maxmemory",
				answer:
					"# Memory\r\nused_memory:100\r\nmaxmemory_policy:noeviction\r\n",
			},
			{
				report: "lacks maxmemory_policy",
				field: "maxmemory_policy",
				answer: "# Memory\r\nused_memory:100\r\nmaxmemory:1000\r\n",
			},
			{
				report: "lacks loading",
				field: "loading",
				answer:
					"# Memory\r\nused_memory:100\r\nmaxmemory:1000\r\nmaxmemory_policy:noeviction\r\n",
			},
			{
				report: "gives used_memory as no number",
				field: "used_memory",
				answer: infoMemory({ used: Number.NaN, max: 1_000 }),
			},
			{
				report: "gives maxmemory empty",
				field: "maxmemory",
				answer:
					"# Memory\r\nused_memory:100\r\nmaxmemory:\r\nmaxmemory_policy:noeviction\r\n",
			},
		])("refuses to start on one that $report", async ({ field, answer }) => {
			info.answer(answer);

			const refusal = await rejectionOf(guard.start(unaborted));

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: UnreadableMemoryInfoError,
					field,
				}),
			);
		});
	});
});
