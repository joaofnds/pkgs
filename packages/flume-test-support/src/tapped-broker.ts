import {
	Broker,
	DeliveredMessage,
	LostResource,
	PositionObservation,
	Subscription,
	SubscriptionAddress,
} from "@joaofnds/flume";

export interface BrokerTaps {
	/** Takes each delivery before its consumer does, and returns the one the consumer takes. */
	delivered(sub: Subscription, message: DeliveredMessage): DeliveredMessage;
	/** Takes each loss the instance asks the broker to record, whether or not the broker then records it. */
	lost?(subscription: SubscriptionAddress, resource: LostResource): void;
	/** Takes each publish the instance asks for, and settles as the instance is to see it settle. */
	publish?(send: () => Promise<void>): Promise<void>;
	/** Takes each read the instance asks for of a topic's broadcast positions, and returns the observation it judges them by. */
	observe?(
		read: () => Promise<PositionObservation>,
	): Promise<PositionObservation>;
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
			lost: (subscription, resource) => {
				taps.lost?.(subscription, resource);
				return retention.lost(subscription, resource);
			},
			observePositions: (topic) => {
				const read = () => retention.observePositions(topic);
				return taps.observe?.(read) ?? read();
			},
			deleteInstancePosition: (position) =>
				retention.deleteInstancePosition(position),
		},
		close: (signal) => broker.close(signal),
		publish: (topic, body, eventId) => {
			const send = () => broker.publish(topic, body, eventId);
			return taps.publish?.(send) ?? send();
		},
		prepare,
	};
}
