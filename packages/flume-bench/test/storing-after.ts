import { BrokerFactory, Clock } from "@joaofnds/flume";
import { elapsed, TappedBroker } from "@joaofnds/flume-test-support";

export function storingAfter(
	factory: BrokerFactory,
	delayMs: number,
	clock: Clock,
): BrokerFactory {
	return (instance) =>
		new TappedBroker(factory(instance), {
			publish: async (send) => {
				await elapsed(delayMs, clock);
				await send();
			},
		});
}
