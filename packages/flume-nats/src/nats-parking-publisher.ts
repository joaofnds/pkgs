import { Bytes, ParkingLostError, SubscriptionAddress } from "@joaofnds/flume";
import { JetStreamClient } from "@nats-io/jetstream";
import { ParkingPublisher } from "./nats-delivered-message";
import { parkingStreamName, parkingSubject } from "./nats-names";
import {
	foundNoStream,
	StreamLookup,
	streamIsMissing,
} from "./publish-failure";

export class NatsParkingPublisher implements ParkingPublisher {
	constructor(
		private readonly client: JetStreamClient,
		private readonly streams: StreamLookup,
	) {}

	async publish(
		subscription: SubscriptionAddress,
		frame: Bytes,
		messageId: string,
	): Promise<void> {
		const stream = parkingStreamName(subscription.topic);

		try {
			await this.client.publish(parkingSubject(subscription), frame, {
				msgID: messageId,
				expect: { streamName: stream },
			});
		} catch (cause) {
			if (foundNoStream(cause) && (await streamIsMissing(this.streams, stream)))
				throw new ParkingLostError(cause);

			throw cause;
		}
	}
}
