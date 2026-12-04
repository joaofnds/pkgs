import { describe, expect, it } from "bun:test";
import { FakeClock } from "../testing/fake-clock";
import { Deadline } from "./deadline";

describe(Deadline, () => {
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

	it("never wakes before the deadline when time is fractional", () => {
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

	it("wakes at once when the deadline has already passed", () => {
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
