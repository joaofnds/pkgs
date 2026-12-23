import { SubscribeOptions } from "../application/subscribe-options";
import { Flume } from "../index";
import { RecordingHandler } from "../testing/recording-handler";

export function ordersWith(
	subscriptions: readonly string[],
	options: SubscribeOptions = {},
): (instance: Flume) => void {
	return (instance) => {
		instance.topic("orders");
		for (const name of subscriptions)
			instance.on(
				{ topic: "orders", subscription: name },
				new RecordingHandler(),
				options,
			);
	};
}
