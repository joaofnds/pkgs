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

	"names the instance a broadcast delivery went to": async (
		fixture: ContractFixture,
	) => {
		const caches = [
			await refreshingCache(fixture),
			await refreshingCache(fixture),
		];

		await caches[0].app.emit(fixture.topic, "refresh");
		await fixture.poll("both instances report the message handled", () =>
			caches.every(({ probe }) => probe.handledCalls.length > 0),
		);

		assertClaim({
			claim: "each instance's delivery names that instance",
			actual: caches.map(({ probe }) =>
				probe.handledCalls.map(({ msg }) => msg.instanceId),
			),
			expected: caches.map(({ app }) => [app.instanceId]),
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

	"refuses to list or redrive the parked messages of a broadcast subscription":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.on(fixture.subscription("refresh-cache"), fixture.handler(), {
				delivery: DeliveryMode.Broadcast,
			});
			await app.start();

			assertClaim({
				claim: "listing and redriving are each refused as broadcast",
				actual: await parkingCalls(app, fixture.subscription("refresh-cache")),
				expected: refusedAs("broadcast"),
			});
		},
};
