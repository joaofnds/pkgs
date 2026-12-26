import { SubscriptionState } from "@joaofnds/flume";

import { LedgerDestination } from "./ledger-destination";
import { LedgerInstance } from "./ledger-instance";

export function subscriptionStateOf(
	app: LedgerInstance,
	destination: LedgerDestination,
): SubscriptionState {
	const found = app.flume
		.status()
		.subscriptions.find(
			({ topic, subscription }) =>
				topic === destination.topic &&
				subscription === destination.subscription,
		);
	if (!found) {
		throw new Error(
			`no subscription ${destination.subscription} on ${destination.topic}`,
		);
	}

	return found.state;
}
