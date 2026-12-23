import { DeliveryMode, Retention } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { HOUR_MS } from "../hour";
import { parkingCalls, refusedAs } from "../readings/parking-calls";
import { refreshingCache } from "../setups/refreshing-cache";

export const broadcastCases = {
	"delivers each broadcast message to every instance running when it was published":
		async (fixture: ContractFixture) => {
			const first = await refreshingCache(fixture);
			const second = await refreshingCache(fixture);
			await first.app.emit(fixture.topic, "before");
			const third = await refreshingCache(fixture);

			await first.app.emit(fixture.topic, "after");
			const handlers = [first.handler, second.handler, third.handler];
			await fixture.until("every instance handles the second message", () =>
				handlers.every(({ payloads }) => payloads.includes("after")),
			);

			assertClaim({
				claim:
					"the instances running at each publish receive it, and the one started between them only the second",
				actual: handlers.map((handler) => handler.payloads),
				expected: [["before", "after"], ["before", "after"], ["after"]],
			});
		},

	"deletes an instance's broadcast position when it stops, so the position holds back no later message":
		async (fixture: ContractFixture) => {
			const retention = Retention.untilAcknowledged({ maxAgeMs: HOUR_MS });
			const stopping = await refreshingCache(fixture, retention);
			const staying = await refreshingCache(fixture, retention);
			await stopping.app.stop();

			await staying.app.emit(fixture.topic, "after the stop");
			await fixture.until(
				"the staying instance handles the message",
				() => staying.handler.events.items.length === 1,
			);

			await fixture.resources.topicLengthReaching(0);
		},

	"refuses to list or redrive the parked messages of a broadcast subscription, of a retired one and of one never declared, each with its cause":
		async (fixture: ContractFixture) => {
			const declaring = fixture.instance();
			declaring.topic(fixture.topic);
			declaring.on(fixture.subscription("refresh-cache"), fixture.handler(), {
				delivery: DeliveryMode.Broadcast,
			});
			declaring.on(fixture.subscription("charge"), fixture.handler());
			await declaring.declare();
			await fixture.instance().retire([fixture.subscription("charge")]);
			const caller = fixture.instance();
			caller.topic(fixture.topic);

			await caller.start();

			assertClaim({
				claim:
					"listing and redriving each refuse with the cause that the subscription is broadcast, retired or not declared",
				actual: {
					broadcast: await parkingCalls(
						caller,
						fixture.subscription("refresh-cache"),
					),
					retired: await parkingCalls(caller, fixture.subscription("charge")),
					undeclared: await parkingCalls(caller, fixture.subscription("audit")),
				},
				expected: {
					broadcast: refusedAs("broadcast"),
					retired: refusedAs("retired"),
					undeclared: refusedAs("not-declared"),
				},
			});
		},
};
