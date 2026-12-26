import { Topic } from "@joaofnds/flume";
import { InstancePosition, SubscriptionAddress } from "@joaofnds/flume/adapter";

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

export async function requireBroadcastPositionKept(
	positions: BroadcastPositions,
	app: LedgerInstance,
	destination: LedgerDestination,
): Promise<void> {
	const position = positionOf(app, destination);
	if (app.lossesReportedHere(destination) > 0) {
		throw new LostBroadcastPositionError(position);
	}

	const kept = await positions.has(position);
	if (!kept) throw new LostBroadcastPositionError(position);
}
