import { describe, expect, it } from "bun:test";
import { FakeClock } from "@joaofnds/flume/testing";
import {
	REDELIVERY_CHECK_PERIOD_MS,
	RedeliveryCheck,
} from "./redelivery-check";

describe(RedeliveryCheck, () => {
	it("is due before the first check", () => {
		const check = new RedeliveryCheck(new FakeClock());

		expect(check.dueInMs).toBe(0);
	});

	it("is due again a period after the last check", () => {
		const clock = new FakeClock();
		const check = new RedeliveryCheck(clock);
		clock.advance(REDELIVERY_CHECK_PERIOD_MS);
		check.checked();

		clock.advance(REDELIVERY_CHECK_PERIOD_MS);

		expect(check.dueInMs).toBe(0);
	});

	it("rounds what is left of a period up to a whole millisecond", () => {
		const clock = new FakeClock();
		const check = new RedeliveryCheck(clock);
		check.checked();

		clock.advance(REDELIVERY_CHECK_PERIOD_MS - 0.5);

		expect(check.dueInMs).toBe(1);
	});
});
