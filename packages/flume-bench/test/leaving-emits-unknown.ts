import { BrokerFactory, EventId, PublishUnknownError } from "@joaofnds/flume";
import { TappedBroker } from "@joaofnds/flume-test-support";

export function leavingEmitsUnknown(factory: BrokerFactory): BrokerFactory {
	return (instance) =>
		new TappedBroker(factory(instance), {
			publish: () =>
				Promise.reject(
					new PublishUnknownError(
						"deadline",
						new EventId({ producer: "load", value: "unanswered" }),
					),
				),
		});
}
