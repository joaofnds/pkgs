import { BrokerFactory, PublishUnknownError } from "@joaofnds/flume";

export function publishingUnknownWhile(
	factory: BrokerFactory,
	unknown: () => boolean,
	seen: () => void = () => {},
): BrokerFactory {
	return (instance) => {
		const broker = factory(instance);
		const publish = broker.publish.bind(broker);

		broker.publish = async (topic, body, eventId) => {
			if (!unknown()) return publish(topic, body, eventId);

			seen();
			throw new PublishUnknownError("deadline", { topic, eventId });
		};

		return broker;
	};
}
