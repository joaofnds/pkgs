import {
	broadcastThresholdMs,
	DeliveryMode,
	EventHandler,
	Flume,
	Retention,
	SubscriptionHealth,
} from "@joaofnds/flume";
import {
	FakeProbe,
	MIN_LEASE_MS,
	MIN_RETENTION_AGE_MS,
} from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../ending";
import { Gate } from "../gate";
import { HolderPause } from "../holder-pause";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";

/** A broadcast position goes dead after three leases without a read or an extension, and another instance's sweeps, a period apart, must see it so twice. */
const DEAD_AND_REMOVED_WITHIN_MS =
	broadcastThresholdMs(MIN_LEASE_MS) + 2 * LONGEST_SWEEP_PERIOD_MS;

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

interface PausedRefresher {
	readonly app: Flume;
	readonly probe: FakeProbe;
	readonly pause: HolderPause;
	readonly released: Gate;
	readonly handler: CollectingHandler;
	readonly refresh: SubscriptionHealth;
}

/** An instance whose one slot holds the first message until `released` opens, and whose lease extensions wait for `pause` to resume, on a topic swept every few seconds. */
async function pausedRefresher(
	fixture: ContractFixture,
): Promise<PausedRefresher> {
	const probe = new FakeProbe();
	const pause = fixture.pause();
	const released = fixture.gate();
	const handler = fixture.handler(() => released.passed);
	const app = fixture.instance({ pause, probe });
	const refresh = refreshingOnAShortWindow(fixture, app, handler);
	await app.start();

	return { app, probe, pause, released, handler, refresh };
}

function refreshingOnAShortWindow(
	fixture: ContractFixture,
	app: Flume,
	handler: EventHandler,
): SubscriptionHealth {
	app.topic(fixture.topic, {
		retention: Retention.window({ maxAgeMs: MIN_RETENTION_AGE_MS }),
	});
	return app.on(fixture.topic, "refresh-cache", handler, {
		delivery: DeliveryMode.Broadcast,
		leaseMs: MIN_LEASE_MS,
		slots: 1,
	});
}

async function holdingFirstMessage(
	fixture: ContractFixture,
	{ app, pause }: PausedRefresher,
): Promise<void> {
	await app.emit(fixture.topic, "before");
	await fixture.until(
		"the paused instance holds the first message",
		() => pause.deliveries.items.length === 1,
	);
}

function resumed({ pause, released }: PausedRefresher): void {
	pause.resume();
	released.open();
}

function payloads(handler: CollectingHandler): unknown[] {
	return handler.events.items.map((event) => event.payload);
}

function unknownGaps(app: Flume): number[] {
	return app.status().gaps.map((gaps) => gaps.unknown.count);
}

/** Whether the instance's status, which it reads back from the server after it reports a gap, counts one of unknown size. */
function countsUnknownGap(app: Flume): boolean {
	return unknownGaps(app).some((count) => count > 0);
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
				() => probe.gapCalls.length > 0 && countsUnknownGap(app),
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
			// Stopping waits for every loss record in progress, so a gap whose write lands after the end still counts.
			await app.stop();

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

	"creates again at new messages the broadcast position another instance removed while its instance was paused past the threshold, and reports a gap of unknown size":
		async (fixture: ContractFixture) => {
			const paused = await pausedRefresher(fixture);
			const live = fixture.instance();
			refreshingOnAShortWindow(fixture, live, fixture.handler());
			await live.start();
			await holdingFirstMessage(fixture, paused);
			await fixture.poll(
				"another instance removes the paused instance's position",
				() => fixture.instancePositionRemoved("refresh-cache", paused.app),
				{ afterMs: DEAD_AND_REMOVED_WITHIN_MS },
			);

			resumed(paused);
			await fixture.poll(
				"the resumed instance reports a gap for its removed position",
				() => paused.probe.gapCalls.length > 0 && countsUnknownGap(paused.app),
			);
			await paused.app.emit(fixture.topic, "after");
			await fixture.until(
				"the resumed instance handles the message published after its position came back",
				() => payloads(paused.handler).includes("after"),
			);

			assertClaim({
				claim:
					"the subscription keeps running, handles what was published once its position came back, and counts one gap of unknown size",
				actual: {
					state: paused.refresh.state,
					handled: payloads(paused.handler),
					unknown: unknownGaps(paused.app),
				},
				expected: {
					state: { status: "running" },
					handled: ["before", "after"],
					unknown: [1],
				},
			});
		},

	"ends a broadcast subscription retired while its instance was paused as retired once it resumes, with no gap":
		async (fixture: ContractFixture) => {
			const paused = await pausedRefresher(fixture);
			await holdingFirstMessage(fixture, paused);
			await fixture
				.instance()
				.retire([{ topic: fixture.topic, subscription: "refresh-cache" }]);
			await fixture.poll(
				"the retire removes the paused instance's position",
				() => fixture.instancePositionRemoved("refresh-cache", paused.app),
			);

			resumed(paused);
			await fixture.poll(
				"the resumed subscription ends",
				() => paused.refresh.state.status === "terminal",
			);
			// Stopping waits for every loss record in progress, so a gap whose write lands after the end still counts.
			await paused.app.stop();

			assertClaim({
				claim:
					"the subscription ends as retired, and reports no gap for its removed position",
				actual: {
					ending: ending(paused.refresh.state),
					gaps: paused.probe.gapCalls.length,
				},
				expected: {
					ending: { reason: "retired" },
					gaps: 0,
				},
			});
		},
};
