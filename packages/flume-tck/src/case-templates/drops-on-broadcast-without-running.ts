import { DropCause } from "@joaofnds/flume";

import { assertClaim } from "../assert-claim";
import { ContractCase } from "../contract-case";
import { refreshingCache } from "../setups/refreshing-cache";

export function dropsOnBroadcastWithoutRunning(
	frame: () => Uint8Array,
	cause: DropCause,
): ContractCase {
	return async (fixture) => {
		const { app, probe, handler } = await refreshingCache(fixture);

		await fixture.resources.publish(frame());
		await fixture.poll(
			"the delivery is dropped",
			() => probe.droppedCalls.length > 0,
		);

		assertClaim({
			claim:
				"the broadcast delivery drops once with its cause and counts in the subscription's status, and its handler never runs",
			actual: {
				runs: handler.events.items.length,
				dropped: probe.droppedCalls.map((call) => call.cause),
				counted: app.status().subscriptions.map((sub) => sub.dropped),
			},
			expected: { runs: 0, dropped: [cause], counted: [1] },
		});
	};
}
