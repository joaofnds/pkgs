import { DeliveredMessage, SettlementUnconfirmedError } from "@joaofnds/flume";
import {
	FakeClock,
	FakeDeliveredMessage,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import { FailoverControls } from "../src/failover-scenario";
import { tappedBroker } from "../src/tapped-broker";
import { keyOfMessage } from "./key-of-message";
import { serverBroadcastPositions } from "./server-broadcast-positions";
import { serverPendingDeliveries } from "./server-pending-deliveries";
import { ServerStoredEvents } from "./server-stored-events";
import { withLostAcknowledgement } from "./with-lost-acknowledgement";

const LEASE_MS = 5_000;
/** How long after the failover the new primary hands back a lost claim, as its claimant's next read cycle does once it reconnects. */
const RECLAIM_AFTER_FAILOVER_MS = 100;

/** Runs the scenario on a fake server standing for the old primary and the replica both. The stall holds every extension the holder asks for until it resumes, so its lease ends as a stalled process's does, and the failover fails each held one, since the primary it went to never answers. The claimant's acknowledgement of the held event, which it claims before the failover, is lost, and the server hands that delivery back `handBackAfterMs` after the failover, shortly by default, as a new primary holding it idle past its lease does at the claimant's next read cycle. The replica holds each delivery at the count the holder saw until the failover, after which it holds none pending. */
export function serverFailoverControls(
	server: FakeServer,
	clock: FakeClock,
	{
		handBackAfterMs = RECLAIM_AFTER_FAILOVER_MS,
	}: { readonly handBackAfterMs?: number } = {},
): FailoverControls {
	const held: FakeDeliveredMessage[] = [];
	const releases: (() => void)[] = [];
	const holderCounts = new Map<string, number>();
	const lost: DeliveredMessage[] = [];
	let failedOver = false;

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
			if (role === "claimant")
				return tappedBroker(broker, {
					delivered: (_sub, message) =>
						!failedOver &&
						message.deliveryCount > 1 &&
						keyOfMessage(message) === "held"
							? withLostAcknowledgement(message, lost)
							: message,
				});

			return tappedBroker(broker, {
				delivered: (_sub, message) => {
					if (message instanceof FakeDeliveredMessage) {
						held.push(message);
						holderCounts.set(message.id, message.deliveryCount);
					}
					return message;
				},
			});
		},
		stopReplication: async () => {},
		deliveryCountOnReplica: async ({ messageId }) =>
			failedOver ? 0 : (holderCounts.get(messageId) ?? 0),
		settledOnReplica: async () => [],
		stallHolder: async () => {
			for (const message of held) releases.push(message.holdExtensionReplies());
		},
		resumeHolder: async () => {
			for (const release of releases.splice(0)) release();
		},
		failover: async () => {
			failedOver = true;
			for (const message of held)
				message.failExtensionsWith(new SettlementUnconfirmedError());
			for (const message of lost.splice(0)) void message.nack(handBackAfterMs);
		},
	};
}
