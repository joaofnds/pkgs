import { DeliveryMode, Flume, Retention } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";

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
};
