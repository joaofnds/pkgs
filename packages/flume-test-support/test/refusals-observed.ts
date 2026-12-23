import { BrokerFactory } from "@joaofnds/flume";

export function refusalsObserved(
	factory: BrokerFactory,
	refused: () => void,
): BrokerFactory {
	return (instance) => {
		const broker = factory(instance);
		const publish = broker.publish.bind(broker);

		broker.publish = (...args) =>
			publish(...args).catch((error: unknown) => {
				refused();
				throw error;
			});

		return broker;
	};
}
