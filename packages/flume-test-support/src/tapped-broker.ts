import {
	activateConsumer,
	Broker,
	DeliveredMessage,
	Subscription,
} from "@joaofnds/flume";

/** `broker`, with each delivery passed through `tap` before its consumer takes it. */
export function tappedBroker(
	broker: Broker,
	tap: (sub: Subscription, message: DeliveredMessage) => DeliveredMessage,
): Broker {
	const prepare: Broker["prepare"] = (sub, lease, deliver, signal) =>
		broker.prepare(sub, lease, (message) => deliver(tap(sub, message)), signal);
	return {
		get connected() {
			return broker.connected;
		},
		get memory() {
			return broker.memory;
		},
		connect: (signal) => broker.connect(signal),
		topology: broker.topology,
		parking: broker.parking,
		retention: broker.retention,
		close: (signal) => broker.close(signal),
		publish: (topic, body, eventId) => broker.publish(topic, body, eventId),
		prepare,
		consume: async (sub, deliver) =>
			activateConsumer(
				await prepare(
					sub,
					{ leaseMs: sub.leaseMs, removesAcknowledged: false },
					deliver,
				),
			),
	};
}
