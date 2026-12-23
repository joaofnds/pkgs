import { BrokerFactory } from "@joaofnds/flume";

export function connectedOnlyWhen(
	factory: BrokerFactory,
	reported: () => boolean,
): BrokerFactory {
	return (instance) => {
		const broker = factory(instance);

		Object.defineProperty(broker, "connected", { get: reported });

		return broker;
	};
}
