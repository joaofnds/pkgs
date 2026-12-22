import {
	BrokerFactory,
	DeliveryMode,
	PublishUnknownError,
	Subscription,
} from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";

/** The broker `factory` builds on `server`, except that its first publish made once `losing` returns true reaches the instance's broadcast subscription alone, is stored nowhere and comes back unknown, as an event does that dies with a primary before its replica holds it. */
export function losingOnePublish(
	factory: BrokerFactory,
	server: FakeServer,
	losing: () => boolean,
): BrokerFactory {
	return (instance) => {
		const broker = factory(instance);
		const prepare = broker.prepare.bind(broker);
		const publish = broker.publish.bind(broker);
		let broadcast: Subscription | undefined;
		let lost = false;

		broker.prepare = (sub, ...rest) => {
			if (sub.delivery === DeliveryMode.Broadcast) broadcast = sub;
			return prepare(sub, ...rest);
		};
		broker.publish = async (topic, body, eventId) => {
			if (lost || !broadcast || !losing()) return publish(topic, body, eventId);

			lost = true;
			await server
				.broker(instance.id)
				.deliverFresh(broadcast, { id: "lost", body });
			throw new PublishUnknownError("deadline", eventId);
		};
		return broker;
	};
}
