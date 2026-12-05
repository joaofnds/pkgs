import {
	Bytes,
	ParkingAddress,
	SubscriptionAddress,
	TopologyLostError,
} from "@joaofnds/flume";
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
		destination: ParkingAddress,
		frame: Bytes,
		messageId: string,
	): Promise<void> {
		const stream = parkingStreamName(destination.topic);
		const subject = parkingSubject(
			new SubscriptionAddress({
				topic: destination.topic,
				namespace: destination.namespace,
				name: destination.subscription,
			}),
		);
		try {
			await this.client.publish(subject, frame, {
				msgID: messageId,
				expect: { streamName: stream },
			});
		} catch (cause) {
			if (foundNoStream(cause) && (await streamIsMissing(this.streams, stream)))
				throw new TopologyLostError(cause);

			throw cause;
		}
	}
}
