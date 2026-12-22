import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import { RevokedSubscriptionControls } from "../src/revoked-subscription-scenario";
import { serverBroadcastPositions } from "./server-broadcast-positions";
import { serverPendingDeliveries } from "./server-pending-deliveries";

const REVOKED = "orders";

/** Runs the scenario on a fake server, where the revoke ends every consumer of the revoked topic as lost, standing in for a broker refusing its reads. */
export function serverRevokedSubscriptionControls(
	server: FakeServer,
	clock: FakeClock,
): RevokedSubscriptionControls {
	const brokers: FakeBroker[] = [];

	return {
		clock,
		random: new FakeRandom(),
		topics: { revoked: REVOKED, kept: "invoices" },
		settleWithinMs: 5_000,
		storedEvents: { has: async () => false },
		pending: serverPendingDeliveries(server),
		positions: serverBroadcastPositions(server),
		broker: (instance) => {
			const broker = server.connect(instance);
			brokers.push(broker);
			return broker;
		},
		revoke: async () => {
			for (const broker of brokers)
				broker.lose((sub) => sub.topic.name === REVOKED);
		},
	};
}
