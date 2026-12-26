import {
	DeliveryMode,
	EventHandler,
	Flume,
	SubscriptionHealth,
} from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";

import { ContractFixture } from "../contract-fixture";
import { SHORTEST_WINDOW } from "../shortest-retention";

export function refreshingOnOneSlot(
	fixture: ContractFixture,
	app: Flume,
	handler: EventHandler,
): SubscriptionHealth {
	app.topic(fixture.topic, { retention: SHORTEST_WINDOW });
	return app.on(fixture.subscription("refresh-cache"), handler, {
		delivery: DeliveryMode.Broadcast,
		leaseMs: MIN_LEASE_MS,
		slots: 1,
	});
}
