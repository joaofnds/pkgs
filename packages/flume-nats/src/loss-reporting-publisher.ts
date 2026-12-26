import { Bytes, TopologyLostError } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";

import { ParkingPublisher } from "./nats-delivered-message";

export class LossReportingPublisher implements ParkingPublisher {
	constructor(
		private readonly parking: ParkingPublisher,
		private readonly lost: (loss: TopologyLostError) => void,
	) {}

	async publish(
		subscription: SubscriptionAddress,
		frame: Bytes,
		messageId: string,
		signal: AbortSignal,
	): Promise<void> {
		try {
			await this.parking.publish(subscription, frame, messageId, signal);
		} catch (cause) {
			if (cause instanceof TopologyLostError) this.lost(cause);
			throw cause;
		}
	}
}
