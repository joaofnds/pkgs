import { TopologyEntryAddress } from "../ports/topology-store";
import { RecordingHandler } from "../testing/recording-handler";
import { billingSubscription } from "./billing-subscription";

export function subscriptionAddress(name: string): TopologyEntryAddress {
	return {
		kind: "subscription",
		subscription: billingSubscription({
			topic: "orders",
			name,
			handler: new RecordingHandler(),
		}),
	};
}
