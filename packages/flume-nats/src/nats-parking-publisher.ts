import { Bytes, ParkingLostError, SubscriptionAddress } from "@joaofnds/flume";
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
			missing: (cause) => new ParkingLostError(cause),
		});
	}
}
