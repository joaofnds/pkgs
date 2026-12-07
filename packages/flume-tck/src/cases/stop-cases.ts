import { DeliveredMessage } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

export const stopCases = {
	"redelivers what a stopped consumer left unsettled to a surviving consumer":
		async (fixture: ContractFixture) => {
			const held = fixture.collector<DeliveredMessage>();
			const holding = fixture.gate();
			const stopping = await fixture.consume("charge", async (msg) => {
				held.add(msg);
				await holding.passed;
			});
			await fixture.publish(new Uint8Array([1]));
			await fixture.until(
				"the stopping consumer holds the message",
				() => held.items.length === 1,
			);
			const received = fixture.collector<DeliveredMessage>();
			await fixture.consume("charge", async (msg) => {
				received.add(msg);
				await msg.ack();
			});

			const stopped = stopping.stop();
			holding.open();
			await stopped;
			await fixture.until(
				"the survivor receives the message",
				() => received.items.length === 1,
			);

			assertClaim({
				claim: "the survivor receives the held message as attempt 2",
				actual: received.items.map(({ id, deliveryCount }) => ({
					id,
					deliveryCount,
				})),
				expected: [{ id: held.items[0].id, deliveryCount: 2 }],
			});
		},
};
