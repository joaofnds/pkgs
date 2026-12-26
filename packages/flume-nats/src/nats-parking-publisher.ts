import { Bytes, ParkingLostError } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";

import { ParkingPublisher } from "./nats-delivered-message";
import { parkingStreamName, parkingSubject } from "./nats-names";
import { StreamPublisher } from "./stream-publisher";

export class NatsParkingPublisher implements ParkingPublisher {
	constructor(private readonly streams: StreamPublisher) {}

	async publish(
		subscription: SubscriptionAddress,
		frame: Bytes,
		messageId: string,
		signal: AbortSignal,
	): Promise<void> {
		await this.streams.publish({
			stream: parkingStreamName(subscription.topic),
			subject: parkingSubject(subscription),
			body: frame,
			messageId,
			signals: [signal],
			lost: (cause) => new ParkingLostError(cause),
		});
	}
}
