import {
	DeliveredMessage,
	SettlementUnconfirmedError,
} from "@joaofnds/flume/adapter";
import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";

import { FailoverControls } from "../src/failover-scenario";
import { TappedBroker } from "../src/tapped-broker";
import { keyOfMessage } from "./key-of-message";
import { serverBroadcastPositions } from "./server-broadcast-positions";
import { serverPendingDeliveries } from "./server-pending-deliveries";
import { ServerStoredEvents } from "./server-stored-events";
import { withLostAcknowledgement } from "./with-lost-acknowledgement";

const LEASE_MS = 5_000;
const RECLAIM_AFTER_FAILOVER_MS = 100;

export function serverFailoverControls(
	server: FakeServer,
	clock: FakeClock,
	{
		handBackAfterMs = RECLAIM_AFTER_FAILOVER_MS,
	}: { readonly handBackAfterMs?: number } = {},
): FailoverControls {
	const holders: FakeBroker[] = [];
	const releases: (() => void)[] = [];
	const lost: DeliveredMessage[] = [];
	let failedOver = false;
	const heldDeliveries = () => holders.flatMap(({ deliveries }) => deliveries);

	return {
		clock,
		random: new FakeRandom(),
		topic: "orders",
		leaseMs: LEASE_MS,
		settleWithinMs: LEASE_MS + 2_000,
		storedEvents: new ServerStoredEvents(server),
		pending: serverPendingDeliveries(server),
		positions: serverBroadcastPositions(server),
		broker: (role) => (instance) => {
			const broker = server.connect(instance);

			if (role === "holder") {
				holders.push(broker);
				return broker;
			}

			return new TappedBroker(broker, {
				delivered: (_sub, message) =>
					!failedOver &&
					message.deliveryCount > 1 &&
					keyOfMessage(message) === "held"
						? withLostAcknowledgement(message, lost)
						: message,
			});
		},
		stopReplication: async () => {},
		deliveryCountOnReplica: async ({ messageId }) => {
			if (failedOver) return 0;

			const latest = heldDeliveries().findLast(({ id }) => id === messageId);

			return latest?.deliveryCount ?? 0;
		},
		settledOnReplica: async () => [],
		stallHolder: async () => {
			for (const message of heldDeliveries()) {
				releases.push(message.holdExtensions());
			}
		},
		resumeHolder: async () => {
			for (const release of releases.splice(0)) release();
		},
		failover: async () => {
			failedOver = true;

			for (const message of heldDeliveries()) {
				message.failExtensionsWith(new SettlementUnconfirmedError());
			}

			for (const message of lost.splice(0)) void message.nack(handBackAfterMs);
		},
	};
}
