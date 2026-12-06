import { DeliveryMode, Flume } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../ending";

async function refreshingCache(fixture: ContractFixture, probe: FakeProbe) {
	const app = fixture.instance({ probe });
	const handler = fixture.handler();
	app.topic(fixture.topic);
	const refresh = app.on(fixture.topic, "refresh-cache", handler, {
		delivery: DeliveryMode.Broadcast,
	});
	await app.start();

	return { app, handler, refresh };
}

function payloads(handler: CollectingHandler): unknown[] {
	return handler.events.items.map((event) => event.payload);
}

function unknownGaps(app: Flume): number[] {
	return app.status().gaps.map((gaps) => gaps.unknown.count);
}

export const broadcastRecreationCases = {
	"creates a broadcast position deleted while its instance runs again at new messages, and reports a gap of unknown size":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const { app, handler, refresh } = await refreshingCache(fixture, probe);
			await app.emit(fixture.topic, "before");
			await fixture.until(
				"the instance handles the first message",
				() => handler.events.items.length === 1,
			);

			await fixture.deleteInstancePosition("refresh-cache", app);
			await fixture.poll(
				"the instance reports a gap for its deleted position",
				() => probe.gapCalls.length > 0,
			);
			await app.emit(fixture.topic, "after");
			await fixture.until(
				"the instance handles the message published after its position came back",
				() => handler.events.items.length === 2,
			);

			assertClaim({
				claim:
					"the subscription keeps running, handles what was published once its position came back, and counts one gap of unknown size",
				actual: {
					state: refresh.state,
					handled: payloads(handler),
					unknown: unknownGaps(app),
				},
				expected: {
					state: { status: "running" },
					handled: ["before", "after"],
					unknown: [1],
				},
			});
		},

	"ends a broadcast subscription retired while its instance runs as retired once its position is deleted, with no gap":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const { app, refresh } = await refreshingCache(fixture, probe);
			await fixture
				.instance()
				.retire([{ topic: fixture.topic, subscription: "refresh-cache" }]);

			await fixture.deleteInstancePosition("refresh-cache", app);
			await fixture.poll(
				"the subscription ends",
				() => refresh.state.status === "terminal",
			);

			assertClaim({
				claim:
					"the subscription ends as retired, and reports no gap for its deleted position",
				actual: {
					ending: ending(refresh.state),
					gaps: probe.gapCalls.length,
				},
				expected: {
					ending: { reason: "retired" },
					gaps: 0,
				},
			});
		},
};
