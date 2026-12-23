import {
	DeliveryMode,
	EventHandler,
	Flume,
	SubscriptionHealth,
} from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { ContractFixture } from "../contract-fixture";
import { SHORTEST_WINDOW } from "../shortest-retention";

export function refreshingOnOneSlot(
	fixture: ContractFixture,
	app: Flume,
	handler: EventHandler,
): SubscriptionHealth {
	app.topic(fixture.topic, { retention: SHORTEST_WINDOW });

	return app.on(
		{ topic: fixture.topic, subscription: "refresh-cache" },
		handler,
		{
			delivery: DeliveryMode.Broadcast,
			leaseMs: MIN_LEASE_MS,
			slots: 1,
		},
	);
}
