import {
	DeliveryMode,
	Flume,
	ParkingRejectedError,
	Retention,
} from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { broadcastDropCases } from "./broadcast-drop-cases";
import { broadcastRecreationCases } from "./broadcast-recreation-cases";

const HOUR_MS = 60 * 60 * 1000;

async function listening(
	fixture: ContractFixture,
	retention?: Retention,
): Promise<{ app: Flume; handler: CollectingHandler }> {
	const app = fixture.instance();
	const handler = fixture.handler();

	app.topic(fixture.topic, { retention });
	app.on(fixture.topic, "refresh-cache", handler, {
		delivery: DeliveryMode.Broadcast,
	});
	await app.start();

	return { app, handler };
}

function parkingRefusal(error: unknown): unknown {
	return error instanceof ParkingRejectedError ? error.reason : error;
}

async function parkingCalls(
	app: Flume,
	{
		topic,
		subscription,
	}: { readonly topic: string; readonly subscription: string },
): Promise<{ listed: unknown; redriven: unknown }> {
	const listed = await app
		.parked(topic, subscription, { limit: 100 })
		.then(() => "listed", parkingRefusal);
	const redriven = await app
		.redrive(topic, subscription, { limit: 100 })
		.then(() => "redriven", parkingRefusal);

	return { listed, redriven };
}

export const broadcastCases = {
	"delivers each broadcast message to every instance running when it was published":
		async (fixture: ContractFixture) => {
			const first = await listening(fixture);
			const second = await listening(fixture);
			await first.app.emit(fixture.topic, "before");
			const third = await listening(fixture);

			await first.app.emit(fixture.topic, "after");
			const handlers = [first.handler, second.handler, third.handler];
			await fixture.until("every instance handles the second message", () =>
				handlers.every((handler) =>
					handler.events.items.some((event) => event.payload === "after"),
				),
			);

			assertClaim({
				claim:
					"the instances running at each publish receive it, and the one started between them only the second",
				actual: handlers.map((handler) =>
					handler.events.items.map((event) => event.payload),
				),
				expected: [["before", "after"], ["before", "after"], ["after"]],
			});
		},

	"deletes an instance's broadcast position when it stops, so the position holds back no later message":
		async (fixture: ContractFixture) => {
			const retention = Retention.untilAcknowledged({ maxAgeMs: HOUR_MS });
			const stopping = await listening(fixture, retention);
			const staying = await listening(fixture, retention);
			await stopping.app.stop();

			await staying.app.emit(fixture.topic, "after the stop");
			await fixture.until(
				"the staying instance handles the message",
				() => staying.handler.events.items.length === 1,
			);

			await fixture.topicLengthReaching(0);
		},

	"refuses to list or redrive the parked messages of a broadcast subscription, of a retired one and of one never declared, each with its cause":
		async (fixture: ContractFixture) => {
			const declaring = fixture.instance();
			declaring.topic(fixture.topic);
			declaring.on(fixture.topic, "refresh-cache", fixture.handler(), {
				delivery: DeliveryMode.Broadcast,
			});
			declaring.on(fixture.topic, "charge", fixture.handler());
			await declaring.declare();
			await fixture
				.instance()
				.retire([{ topic: fixture.topic, subscription: "charge" }]);
			const caller = fixture.instance();
			caller.topic(fixture.topic);
			await caller.start();

			assertClaim({
				claim:
					"listing and redriving each refuse with the cause that the subscription is broadcast, retired or not declared",
				actual: {
					broadcast: await parkingCalls(caller, {
						topic: fixture.topic,
						subscription: "refresh-cache",
					}),
					retired: await parkingCalls(caller, {
						topic: fixture.topic,
						subscription: "charge",
					}),
					undeclared: await parkingCalls(caller, {
						topic: fixture.topic,
						subscription: "audit",
					}),
				},
				expected: {
					broadcast: { listed: "broadcast", redriven: "broadcast" },
					retired: { listed: "retired", redriven: "retired" },
					undeclared: { listed: "not-declared", redriven: "not-declared" },
				},
			});
		},

	...broadcastDropCases,
	...broadcastRecreationCases,
};
