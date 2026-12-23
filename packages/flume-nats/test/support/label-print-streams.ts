import { JetStreamInspector } from "./jetstream-inspector";
import { SubscriptionStreams } from "./subscription-streams";

export function labelPrintStreams(
	inspector: JetStreamInspector,
	topic: string,
): SubscriptionStreams {
	return new SubscriptionStreams(inspector, {
		topic,
		subscription: "shipping.label_print",
	});
}
