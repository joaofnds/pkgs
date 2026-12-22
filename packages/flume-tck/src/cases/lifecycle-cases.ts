import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { outcomeOf } from "../outcome";

/** Runs a consumer that acknowledges the message `settled` and leaves the later message `left` to its lease, then stops it. */
async function lifetime(
	fixture: ContractFixture,
	{ settled, left }: { readonly settled: number; readonly left: number },
): Promise<void> {
	const finished = fixture.collector<number>();
	const consumer = await fixture.consume(
		"charge",
		async (msg) => {
			if (msg.body[0] === settled) await msg.ack();

			finished.add(msg.body[0]);
		},
		{ leaseMs: MIN_LEASE_MS },
	);

	await fixture.publish(new Uint8Array([settled]));
	await fixture.publish(new Uint8Array([left]));
	await fixture.until(
		`a consumer settles message ${settled} and leaves message ${left}`,
		() => [settled, left].every((message) => finished.items.includes(message)),
	);
	await consumer.stop();
}

export const lifecycleCases = {
	"settles each delivery across successive consumer lifetimes on one broker":
		async (fixture: ContractFixture) => {
			await lifetime(fixture, { settled: 1, left: 2 });
			await lifetime(fixture, { settled: 3, left: 4 });
			const received = fixture.collector<number>();
			await fixture.consume(
				"charge",
				async (msg) => {
					received.add(msg.body[0]);
					await msg.ack();
				},
				{ leaseMs: MIN_LEASE_MS },
			);

			await fixture.until(
				"the last consumer receives what the earlier ones left unsettled",
				() => [2, 4].every((message) => received.items.includes(message)),
				{ afterMs: MIN_LEASE_MS },
			);

			assertClaim({
				claim: "the last consumer receives nothing an earlier one settled",
				actual: received.items.toSorted(),
				expected: [2, 4],
			});
		},

	"runs a deploy step's declare and retire and then starts on one instance":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "old-charge", fixture.handler());
			await earlier.declare();
			const handler = fixture.handler();
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", handler);

			const outcomes = [
				await outcomeOf(app.declare({ reconcile: true })),
				await outcomeOf(
					app.retire([{ topic: fixture.topic, subscription: "old-charge" }]),
				),
				await outcomeOf(app.start()),
			];

			assertClaim({
				claim:
					"the declare, the retire and the start each resolve on one instance",
				actual: outcomes,
				expected: ["resolved", "resolved", "resolved"],
			});
			await app.emit(fixture.topic, 1);
			await fixture.until("the started subscription handles its event", () =>
				handler.events.items.some((event) => event.payload === 1),
			);
			assertClaim({
				claim:
					"the retire deletes the retired subscription's position and the start runs the registered one",
				actual: {
					retiredPosition: await fixture.positionPresent("old-charge"),
					handled: handler.events.items.map((event) => event.payload),
				},
				expected: { retiredPosition: false, handled: [1] },
			});
		},
};
