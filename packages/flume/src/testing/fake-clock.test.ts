import { describe, expect, it } from "bun:test";
import { MAX_TIMER_DELAY_MS } from "../ports/clock";
import { InvalidTimerDelayError } from "../ports/invalid-timer-delay-error";
import { anError } from "../test-support/an-error";
import { FakeClock } from "./fake-clock";

describe(FakeClock, () => {
	it("fires a timer once fake time reaches its delay", () => {
		const clock = new FakeClock();
		const fired: number[] = [];
		clock.after(50, () => fired.push(clock.monotonicNow()));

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
		clock.after(30, () => fired.push(`late at ${clock.monotonicNow()}`));
		clock.after(10, () => {
			fired.push(`early at ${clock.monotonicNow()}`);
			clock.after(5, () => fired.push(`chained at ${clock.monotonicNow()}`));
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

	it("moves time forward when no timer is due", () => {
		const clock = new FakeClock(new Date(1_000));

		clock.advance(25);

		expect([clock.monotonicNow(), clock.now()]).toEqual([25, new Date(1_025)]);
	});

	it("moves wall time with the timers it fires", () => {
		const clock = new FakeClock(new Date(1000));
		const seen: number[] = [];
		clock.after(20, () => seen.push(clock.now().getTime()));

		clock.advance(30);

		expect(seen).toEqual([1020]);
	});

	it("keeps time moving forward when a timer advances the clock further", () => {
		const clock = new FakeClock();
		clock.after(10, () => clock.advance(20));

		clock.advance(10);

		expect(clock.monotonicNow()).toBe(30);
	});

	it.each([
		["a negative delay", -1],
		["a fractional delay", 1.5],
		["an infinite delay", Number.POSITIVE_INFINITY],
		["a delay past the timer limit", 2 ** 31],
	])("refuses %s", (_, ms) => {
		const clock = new FakeClock();

		expect(() => clock.after(ms, () => {})).toThrow(
			anError(InvalidTimerDelayError, {
				delayMs: ms,
				maximumMs: MAX_TIMER_DELAY_MS,
			}),
		);
	});
});
