import { describe, expect, it } from "bun:test";

import { MAX_TIMER_DELAY_MS } from "../ports/clock";
import { FakeClock } from "../testing/fake-clock";
import { Deadline } from "./deadline";

describe(Deadline, () => {
	it("counts down the time that remains, and stops at none", () => {
		const clock = new FakeClock();
		const deadline = new Deadline(clock, 100);

		clock.advance(40);
		const midway = deadline.remainingMs;
		clock.advance(70);

		expect([midway, deadline.remainingMs]).toEqual([60, 0]);
	});

	it("passes once its duration has", () => {
		const clock = new FakeClock();
		const deadline = new Deadline(clock, 100);

		clock.advance(99);
		const justBefore = deadline.passed;
		clock.advance(1);

		expect([justBefore, deadline.passed]).toEqual([false, true]);
	});

	it("wakes once its duration has passed", () => {
		const clock = new FakeClock();
		const deadline = new Deadline(clock, 100);
		let woke = false;

		deadline.onExpiry(() => {
			woke = true;
		});
		clock.advance(100);

		expect(woke).toBe(true);
	});

	describe("when time is fractional", () => {
		it("starts with no more than its duration", () => {
			const clock = new FakeClock();
			clock.advance(0.01);

			const deadline = new Deadline(clock, MAX_TIMER_DELAY_MS);

			expect(deadline.remainingMs).toBe(MAX_TIMER_DELAY_MS);
		});

		it("never wakes before the deadline", () => {
			const clock = new FakeClock();
			const deadline = new Deadline(clock, 100);
			clock.advance(0.5);
			let woke = false;

			deadline.onExpiry(() => {
				woke = true;
			});
			clock.advance(99.4);

			expect(woke).toBe(false);
		});
	});

	describe("when the deadline has already passed", () => {
		it("wakes at once", () => {
			const clock = new FakeClock();
			const deadline = new Deadline(clock, 100);
			clock.advance(150);
			let woke = false;

			deadline.onExpiry(() => {
				woke = true;
			});
			clock.advance(0);

			expect(woke).toBe(true);
		});
	});
});
