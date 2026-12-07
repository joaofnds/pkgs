import { describe, expect, it } from "bun:test";
import { SystemRandom } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { ContractFixture } from "../src/contract-fixture";
import { ConditionWait } from "../src/wait";
import { fakeBrokerServer } from "./fake-broker-server";
import { rejectionOf } from "./rejection-of";

describe("ContractFixture", () => {
	describe("when a read it repeats until a condition holds fails", () => {
		it("ends the wait with that failure, before the wait's time runs out", async () => {
			const fixture = new ContractFixture({
				server: fakeBrokerServer(),
				wait: new ConditionWait(new FakeClock(), 1_000),
				random: new SystemRandom(),
				retryLatenessMs: 0,
				gapCountBound: "exact",
			});
			const failure = new Error("the stream is gone");
			let reads = 0;

			const ended = await rejectionOf(
				fixture.readUntil("the read holds", async () => {
					reads += 1;
					if (reads > 1) throw failure;
					return false;
				}),
			);

			expect(ended).toBe(failure);
		});
	});
});
