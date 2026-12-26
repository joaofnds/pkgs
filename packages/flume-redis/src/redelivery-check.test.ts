import { describe, expect, it } from "bun:test";

import { FakeClock } from "@joaofnds/flume/testing";

import { RedeliveryCheck } from "./redelivery-check";

describe(RedeliveryCheck, () => {
	it("is due before the first check", () => {
		const check = new RedeliveryCheck(new FakeClock());

		expect(check.dueInMs).toBe(0);
	});

	it("is due again a second after the last check", () => {
		const clock = new FakeClock();
		const check = new RedeliveryCheck(clock);
		clock.advance(500);
		check.checked();
		const dueAtTheCheck = check.dueInMs;

		clock.advance(1_000);

		expect({ dueAtTheCheck, dueASecondLater: check.dueInMs }).toEqual({
			dueAtTheCheck: 1_000,
			dueASecondLater: 0,
		});
	});

	it("rounds what is left of the second up to a whole millisecond", () => {
		const clock = new FakeClock();
		const check = new RedeliveryCheck(clock);
		check.checked();

		clock.advance(999.5);

		expect(check.dueInMs).toBe(1);
	});
});
