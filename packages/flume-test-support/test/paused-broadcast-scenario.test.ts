import { describe, expect, it } from "bun:test";
import { SubscriptionAddress, SystemClock, Topic } from "@joaofnds/flume";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";
import { BroadcastPosition } from "../src/broadcast-positions";
import {
	PausedBroadcastControls,
	pausedBroadcastScenario,
} from "../src/paused-broadcast-scenario";

const LEASE_MS = 5_000;

/** Runs the scenario on a fake server, where the pause drops every connection the paused instance opened and deletes its position at once, standing in for a removal past the threshold. */
function controlsOn(server: FakeServer): PausedBroadcastControls {
	const paused: FakeBroker[] = [];

	return {
		topic: "orders",
		leaseMs: LEASE_MS,
		removedWithinMs: 1_000,
		settleWithinMs: 5_000,
		storedEvents: { has: async () => false },
		positions: {
			has: async (position) =>
				server
					.instancePositions(new Topic(position.topic), 0)
					.some(({ instanceId }) => instanceId === position.instanceId),
		},
		broker: (role) => (instance) => {
			const broker = server.connect(instance);
			if (role === "paused") paused.push(broker);
			return broker;
		},
		pause: async (position) => {
			for (const broker of paused) broker.dropConnection();
			server.deleteInstancePosition(instancePosition(position));
		},
		resume: async () => {
			for (const broker of paused) broker.restoreConnection();
		},
	};
}

function instancePosition({
	topic,
	namespace,
	subscription,
	instanceId,
}: BroadcastPosition) {
	return {
		subscription: new SubscriptionAddress({
			topic: new Topic(topic),
			namespace,
			name: subscription,
		}),
		instanceId,
	};
}

describe(pausedBroadcastScenario, () => {
	it("reports the paused instance's position recreated with a gap of unknown size, and each instance taking an event emitted afterwards", async () => {
		const evidence = await pausedBroadcastScenario(
			controlsOn(new FakeServer({ clock: new SystemClock() })),
		);

		expect(evidence).toEqual({
			unknownGaps: 1,
			before: {
				paused: { deliveries: 1, effects: 1, parking: 0 },
				other: { deliveries: 1, effects: 1, parking: 0 },
			},
			after: {
				paused: { deliveries: 1, effects: 1, parking: 0 },
				other: { deliveries: 1, effects: 1, parking: 0 },
			},
		});
	}, 20_000);
});
