import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { billingSubscription } from "./billing-subscription";
import { retireEntry } from "./retire-entry";

export function retireSubscription(server: FakeServer, name: string): void {
	retireEntry(server, {
		kind: "subscription",
		subscription: billingSubscription({
			topic: "orders",
			name,
			handler: new RecordingHandler(),
		}),
	});
}
