import {
	Bytes,
	FlumeInstance,
	ParkingLostError,
	SubscriptionAddress,
} from "@joaofnds/flume";
import { JetStreamSession } from "./jetstream-session";
import { ParkingPublisher } from "./nats-delivered-message";
import { parkingStreamName, parkingSubject } from "./nats-names";
import { foundNoStream, streamIsMissing } from "./publish-failure";
import { repeatedWhileInProcess } from "./repeated-while-in-process";

export class NatsParkingPublisher implements ParkingPublisher {
	constructor(
		private readonly session: JetStreamSession,
		private readonly instance: FlumeInstance,
	) {}

	async publish(
		subscription: SubscriptionAddress,
		frame: Bytes,
		messageId: string,
		signal: AbortSignal,
	): Promise<void> {
		const { client, manager, state } = this.session;
		const { clock, random } = this.instance;
		const stream = parkingStreamName(subscription.topic);

		try {
			await repeatedWhileInProcess(
				(timeout) =>
					client.publish(parkingSubject(subscription), frame, {
						msgID: messageId,
						expect: { streamName: stream },
						timeout,
					}),
				{ clock, random, connection: state, signals: [signal] },
			);
		} catch (cause) {
			if (
				foundNoStream(cause) &&
				(await streamIsMissing(manager.streams, stream))
			)
				throw new ParkingLostError(cause);

			throw cause;
		}
	}
}
