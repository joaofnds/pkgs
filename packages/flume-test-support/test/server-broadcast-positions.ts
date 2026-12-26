import { FakeServer } from "@joaofnds/flume/testing";

import { BroadcastPositions } from "../src/broadcast-positions";

export function serverBroadcastPositions(
	server: FakeServer,
): BroadcastPositions {
	return {
		has: async (position) =>
			server.state
				.instancePositions(position.subscription.topic, 0)
				.some(({ instanceId }) => instanceId === position.instanceId),
	};
}
