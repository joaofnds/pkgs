import { SubscribeOptions } from "../application/subscribe-options";
import { Flume, type SubscriptionHealth } from "../index";
import { RecordingHandler } from "../testing/recording-handler";

export function subscribeToOrders(
	instance: Flume,
	subscription: string,
	options: SubscribeOptions = {},
): SubscriptionHealth {
	return instance.on(
		{ topic: "orders", subscription },
		new RecordingHandler(),
		options,
	);
}
