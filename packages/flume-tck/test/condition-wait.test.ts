import { describe, expect, it } from "bun:test";
import { FakeClock } from "@joaofnds/flume/testing";
import { ConditionUnmetError } from "@joaofnds/flume-test-support";
import { ConditionWait } from "../src/wait";
import { rejectionOf } from "./rejection-of";

describe(ConditionWait, () => {
	describe("until", () => {
		it("resolves once a change shows the condition holds", async () => {
			const wait = new ConditionWait(new FakeClock(), 1_000);
			let held = false;
			const waiting = wait.until("the condition holds", () => held);

			held = true;
			wait.changed();

			expect(await waiting).toBeUndefined();
		});

		it("rejects naming the condition once its time runs out", async () => {
			const clock = new FakeClock();
			const wait = new ConditionWait(clock, 1_000);
			const waiting = wait.until("the condition holds", () => false, {
				afterMs: 500,
			});

			clock.advance(1_500);

			expect(await rejectionOf(waiting)).toEqual(
				expect.objectContaining({
					constructor: ConditionUnmetError,
					condition: "the condition holds",
					withinMs: 1_500,
				}),
			);
		});
	});
});
