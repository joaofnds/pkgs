import { DeliveredMessage } from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { latestRetryStartMs } from "../retry-curve";

export const redeliveryCases = {
	"redelivers a nacked event with its delivery count raised to 2": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		const handler = fixture.handler(async (event) => {
			if (event.deliveryCount === 1) throw new Error("first attempt fails");
		});
		app.topic(fixture.topic);
		app.on(fixture.topic, "charge", handler);
		await app.start();

		await app.emit(fixture.topic, 1);
		await fixture.until(
			"the event is redelivered",
			() => handler.events.items.length === 2,
			{
				afterMs: latestRetryStartMs({
					failedAttempt: 1,
					retryLatenessMs: fixture.retryLatenessMs,
				}),
			},
		);

		assertClaim({
			claim: "the redelivery counts as attempt 2",
			actual: handler.events.items.map((event) => event.deliveryCount),
			expected: [1, 2],
		});
	},

	"redelivers a message whose delivery callback rejected": async (
		fixture: ContractFixture,
	) => {
		const received = fixture.collector<DeliveredMessage>();
		await fixture.consume(
			"charge",
			async (msg) => {
				received.add(msg);
				if (msg.deliveryCount === 1) throw new Error("callback rejects");

				await msg.ack();
			},
			{ leaseMs: MIN_LEASE_MS },
		);

		await fixture.publish(new Uint8Array([1]));
		await fixture.until(
			"the message is redelivered",
			() => received.items.length === 2,
			{ afterMs: MIN_LEASE_MS },
		);

		assertClaim({
			claim: "the redelivery counts as attempt 2",
			actual: received.items.map((msg) => msg.deliveryCount),
			expected: [1, 2],
		});
	},

	"keeps a failing handler from affecting an independent subscription": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		const failing = fixture.handler(async () => {
			throw new Error("handler fails");
		});
		const independent = fixture.handler();
		app.topic(fixture.topic);
		app.on(fixture.topic, "charge", failing);
		app.on(fixture.topic, "notify", independent);
		await app.start();
		await app.emit(fixture.topic, 1);
		await fixture.until(
			"the failing handler sees the event again",
			() => failing.events.items.length >= 2,
			{
				afterMs: latestRetryStartMs({
					failedAttempt: 1,
					retryLatenessMs: fixture.retryLatenessMs,
				}),
			},
		);

		await app.emit(fixture.topic, 2);
		await fixture.until("the independent handler handles the later event", () =>
			independent.events.items.some((event) => event.payload === 2),
		);

		assertClaim({
			claim: "the independent subscription handles each event once",
			actual: independent.events.items.map((event) => event.payload),
			expected: [1, 2],
		});
	},
};
