import {
	BrokerFactory,
	EventId,
	PublishUnknownError,
	Topic,
} from "@joaofnds/flume";
import { TappedBroker } from "@joaofnds/flume-test-support";

export function leavingEmitsUnknown(factory: BrokerFactory): BrokerFactory {
	return (instance) =>
		new TappedBroker(factory(instance), {
			publish: () =>
				Promise.reject(
					new PublishUnknownError("deadline", {
						topic: new Topic("load"),
						eventId: new EventId({ producer: "load", value: "unanswered" }),
					}),
				),
		});
}
