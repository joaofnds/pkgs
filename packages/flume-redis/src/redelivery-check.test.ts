import { describe, expect, it } from "bun:test";
import { FakeClock } from "@joaofnds/flume/testing";
import {
	REDELIVERY_CHECK_PERIOD_MS,
	RedeliveryCheck,
} from "./redelivery-check";

describe(RedeliveryCheck, () => {
	it("is due before the first check", () => {
		const check = new RedeliveryCheck(new FakeClock());

		expect(check.due).toBe(true);
	});

	it("is not due again until a period after the last check", () => {
		const clock = new FakeClock();
		const check = new RedeliveryCheck(clock);
		clock.advance(REDELIVERY_CHECK_PERIOD_MS);
		check.checked();

		clock.advance(REDELIVERY_CHECK_PERIOD_MS - 1);
		const justBefore = check.due;
		clock.advance(1);

		expect([justBefore, check.due]).toEqual([false, true]);
	});
});
