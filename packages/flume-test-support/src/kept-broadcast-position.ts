import { InstancePosition, SubscriptionAddress, Topic } from "@joaofnds/flume";
import { BroadcastPositions } from "./broadcast-positions";
import { LedgerInstance } from "./delivery-ledger";
import { LedgerDestination } from "./ledger-destination";
import { LostBroadcastPositionError } from "./lost-broadcast-position-error";

/** The broadcast position the instance reads the destination's events from. */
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

/** Requires a live instance to have kept its broadcast position through the run: the broker still holds it, and the instance reported no gap of unknown size on it, as it does whenever it recreates a removed one. */
export async function requireBroadcastPositionKept(
	positions: BroadcastPositions,
	app: LedgerInstance,
	destination: LedgerDestination,
): Promise<void> {
	const position = positionOf(app, destination);
	const recreated = app.flume
		.status()
		.gaps.some(
			(gap) =>
				gap.topic === destination.topic &&
				gap.namespace === destination.namespace &&
				gap.subscription === destination.subscription &&
				gap.unknown.count > 0,
		);

	if (recreated || !(await positions.has(position)))
		throw new LostBroadcastPositionError(position);
}
