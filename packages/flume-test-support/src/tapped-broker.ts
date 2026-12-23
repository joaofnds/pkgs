import {
	Broker,
	DeliveredMessage,
	LostResource,
	PositionObservation,
	Subscription,
	SubscriptionAddress,
} from "@joaofnds/flume";

export interface BrokerTaps {
	delivered(sub: Subscription, message: DeliveredMessage): DeliveredMessage;
	lost?(subscription: SubscriptionAddress, resource: LostResource): void;
	publish?(send: () => Promise<void>): Promise<void>;
	observe?(
		read: () => Promise<PositionObservation>,
	): Promise<PositionObservation>;
}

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
