import { SubscribeOptions } from "../application/subscribe-options";
import { Flume, type SubscriptionHealth } from "../index";
import { RecordingHandler } from "../testing/recording-handler";

export function registerCharge(
	instance: Flume,
	options: SubscribeOptions = {},
): SubscriptionHealth {
	instance.topic("orders");

	return instance.on(
		{ topic: "orders", subscription: "charge" },
		new RecordingHandler(),
		options,
	);
}
