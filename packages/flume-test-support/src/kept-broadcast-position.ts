import { InstancePosition, SubscriptionAddress, Topic } from "@joaofnds/flume";
import { BroadcastPositions } from "./broadcast-positions";
import { LedgerDestination } from "./ledger-destination";
import { LedgerInstance } from "./ledger-instance";
import { LostBroadcastPositionError } from "./lost-broadcast-position-error";

export function positionOf(
	app: LedgerInstance,
	destination: LedgerDestination,
): InstancePosition {
	return {
		subscription: new SubscriptionAddress({
			topic: new Topic(destination.topic),
			namespace: destination.namespace,
			name: destination.subscription,
		}),
		instanceId: app.flume.instanceId,
	};
}

/** The subscription's gaps cannot tell whether this instance kept its position, since they sum every instance's losses. */
export async function requireBroadcastPositionKept(
	positions: BroadcastPositions,
	app: LedgerInstance,
	destination: LedgerDestination,
): Promise<void> {
	const position = positionOf(app, destination);
	if (app.reportedLosses(destination) > 0 || !(await positions.has(position)))
		throw new LostBroadcastPositionError(position);
}
