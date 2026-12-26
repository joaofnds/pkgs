import { describe, expect, it } from "bun:test";

import { InvalidTimerDelayError } from "../ports/invalid-timer-delay-error";
import { anError } from "../test-support/an-error";
import { FakeClock } from "./fake-clock";

describe(FakeClock, () => {
	it("starts its monotonic time away from zero, as a process that has been running does", () => {
		expect(new FakeClock().monotonicNow()).toBeGreaterThan(0);
	});

	it("fires a timer once fake time reaches its delay", () => {
		const clock = new FakeClock();
		const startMs = clock.monotonicNow();
		const fired: number[] = [];
		clock.after(50, () => fired.push(clock.monotonicNow() - startMs));

		clock.advance(50);

		expect(fired).toEqual([50]);
	});

	it("holds a timer while fake time stays short of its delay", () => {
		const clock = new FakeClock();
		const fired: number[] = [];
		clock.after(50, () => fired.push(clock.monotonicNow()));

		clock.advance(49);

		expect(fired).toEqual([]);
	});

	it("ends a turn once the work already queued in it has run", async () => {
		const log: string[] = [];
		const ended = new FakeClock().turnEnd().then(() => log.push("ended"));
		void Promise.resolve()
			.then(() => log.push("first step"))
			.then(() => log.push("second step"));

		await ended;

		expect(log).toEqual(["first step", "second step", "ended"]);
	});

	it("counts the timers still waiting to fire", () => {
		const clock = new FakeClock();
		clock.after(10, () => {});
		const cancel = clock.after(20, () => {});
		clock.after(30, () => {});

		cancel();
		clock.advance(10);

		expect(clock.pendingTimers).toBe(1);
	});

	it("never fires a cancelled timer", () => {
		const clock = new FakeClock();
		const fired: string[] = [];
		const cancel = clock.after(10, () => fired.push("cancelled"));

		cancel();
		clock.advance(10);

		expect(fired).toEqual([]);
	});

	it("fires timers in due order at their own times, including one a timer scheduled", () => {
		const clock = new FakeClock();
		const fired: string[] = [];
		clock.after(30, () => fired.push(`late at ${clock.now().getTime()}`));
		clock.after(10, () => {
			fired.push(`early at ${clock.now().getTime()}`);
			clock.after(5, () => fired.push(`chained at ${clock.now().getTime()}`));
		});

		clock.advance(40);

		expect(fired).toEqual(["early at 10", "chained at 15", "late at 30"]);
	});

	it("fires timers due at the same moment in the order they were set", () => {
		const clock = new FakeClock();
		const fired: string[] = [];
		clock.after(10, () => fired.push("first"));
		clock.after(10, () => fired.push("second"));

		clock.advance(10);

		expect(fired).toEqual(["first", "second"]);
	});

	it("fires a timer set for part of a millisecond once that whole millisecond has passed", () => {
		const clock = new FakeClock();
		let fired = false;
		clock.after(1.5, () => {
			fired = true;
		});

		clock.advance(1.5);
		const firedEarly = fired;
		clock.advance(0.5);

		expect({ firedEarly, fired }).toEqual({ firedEarly: false, fired: true });
	});

	it("moves wall time with the timers it fires", () => {
		const clock = new FakeClock(new Date(1000));
		const seen: number[] = [];
		clock.after(20, () => seen.push(clock.now().getTime()));

		clock.advance(30);

		expect(seen).toEqual([1020]);
	});

	describe("reset", () => {
		const start = new Date("2026-01-01T00:00:00Z");

		it("returns to the moment it started at", () => {
			const clock = new FakeClock(start);
			const startMs = clock.monotonicNow();
			clock.advance(10);

			clock.reset();

			expect([clock.now(), clock.monotonicNow()]).toEqual([start, startMs]);
		});

		it("forgets the timers still waiting to fire", () => {
			const clock = new FakeClock(start);
			clock.after(10, () => {});

			clock.reset();

			expect(clock.pendingTimers).toBe(0);
		});
	});

	describe("when no timer is due", () => {
		it("moves time forward", () => {
			const clock = new FakeClock(new Date(1_000));
			const startMs = clock.monotonicNow();

			clock.advance(25);

			expect([clock.monotonicNow() - startMs, clock.now()]).toEqual([
				25,
				new Date(1_025),
			]);
		});
	});

	describe("when a timer advances the clock further", () => {
		it("keeps time moving forward", () => {
			const clock = new FakeClock();
			const startMs = clock.monotonicNow();
			clock.after(10, () => clock.advance(20));

			clock.advance(10);

			expect(clock.monotonicNow() - startMs).toBe(30);
		});
	});

	describe("when elapsed time is negative or not finite", () => {
		it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
			"refuses to advance by %p",
			(ms) => {
				expect(() => new FakeClock().advance(ms)).toThrow(RangeError);
			},
		);
	});

	describe("when a delay is no number", () => {
		it("refuses it", () => {
			expect(() => new FakeClock().after(Number.NaN, () => {})).toThrow(
				anError(InvalidTimerDelayError),
			);
		});
	});
});
