import { expect, it } from "bun:test";
import { resolveReclaim } from "./options";
import { RedisReclaimSchedule } from "./redis-reclaim-schedule";

it("spends one capacity-bearing turn per decision at the exact staggered sweep boundaries", () => {
	let now = 100;
	let samples = 0;
	const jitter = [0.999999, 0, 0.5];
	const schedule = new RedisReclaimSchedule(resolveReclaim(), {
		now: () => now,
		random: () => jitter[samples++],
	});

	expect(schedule.reclaimNext()).toBe(true);
	expect(schedule.blockMs(5000)).toBe(1250);
	expect(schedule.blockMs(30)).toBe(30);

	now = 1349.5;
	expect(schedule.reclaimNext()).toBe(false);
	expect(schedule.reclaimNext()).toBe(false);
	expect(schedule.blockMs(5000)).toBe(1);
	expect(samples).toBe(1);

	now = 1350;
	expect(schedule.reclaimNext()).toBe(true);
	expect(schedule.blockMs(5000)).toBe(1000);

	// All slots were held past the next deadline. The previous grant reclaimed,
	// so a fresh read still runs before the next eligible scan at this same time.
	now = 4000;
	expect(schedule.reclaimNext()).toBe(false);
	expect(schedule.blockMs(5000)).toBe(1);
	expect(schedule.reclaimNext()).toBe(true);
	expect(schedule.blockMs(5000)).toBe(1125);
	expect(samples).toBe(3);
});
