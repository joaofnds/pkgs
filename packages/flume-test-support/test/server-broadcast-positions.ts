import { FakeServer } from "@joaofnds/flume/testing";
import { BroadcastPositions } from "../src/broadcast-positions";

/** Reads the fake server's broadcast positions, as an adapter's test reads its broker's. */
export function serverBroadcastPositions(
	server: FakeServer,
): BroadcastPositions {
	return {
		has: async (position) =>
			server
				.instancePositions(position.subscription.topic, 0)
				.some(({ instanceId }) => instanceId === position.instanceId),
	};
}
