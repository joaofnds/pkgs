import {
	activateConsumer,
	Broker,
	DeliveredMessage,
	LostResource,
	Subscription,
	SubscriptionAddress,
} from "@joaofnds/flume";

export interface BrokerTaps {
	/** Takes each delivery before its consumer does, and returns the one the consumer takes. */
	delivered(sub: Subscription, message: DeliveredMessage): DeliveredMessage;
	/** Takes each loss the instance recorded on the broker, once the broker holds it. */
	lost?(subscription: SubscriptionAddress, resource: LostResource): void;
}

/** `broker`, with each delivery and each recorded loss passed through `taps`. */
export function tappedBroker(broker: Broker, taps: BrokerTaps): Broker {
	const prepare: Broker["prepare"] = (sub, lease, deliver, signal) =>
		broker.prepare(
			sub,
			lease,
			(message) => deliver(taps.delivered(sub, message)),
			signal,
		);
	const { retention } = broker;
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
		retention: {
			sweep: (sweep) => retention.sweep(sweep),
			gaps: (topic) => retention.gaps(topic),
			backlog: (topic) => retention.backlog(topic),
			lost: async (subscription, resource) => {
				await retention.lost(subscription, resource);
				taps.lost?.(subscription, resource);
			},
			observePositions: (topic) => retention.observePositions(topic),
			deleteInstancePosition: (position) =>
				retention.deleteInstancePosition(position),
		},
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
