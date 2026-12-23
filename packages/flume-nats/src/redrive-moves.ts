import { Bytes, SubscriptionAddress, TopologyLostError } from "@joaofnds/flume";
import { deleteParked } from "./delete-parked";
import { JetStreamSession } from "./jetstream-session";
import {
	redriveMessageId,
	redriveStreamName,
	redriveSubject,
	StoredPosition,
} from "./nats-names";
import { StreamPublisher } from "./stream-publisher";
import { topologyWrite } from "./topology-refusal";

export interface RedriveMove {
	readonly subscription: SubscriptionAddress;
	readonly envelope: Bytes;
	readonly source: StoredPosition;
}

export class RedriveMoves {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly streams: StreamPublisher,
	) {}

	run({ subscription, envelope, source }: RedriveMove): Promise<boolean> {
		return topologyWrite(async () => {
			const { duplicate } = await this.streams.publish({
				stream: redriveStreamName(subscription.topic),
				subject: redriveSubject(subscription),
				body: envelope,
				messageId: redriveMessageId(source),
				signals: [],
				missing: (cause) =>
					new TopologyLostError({ lost: ["messages"], cause }),
			});

			await deleteParked(
				this.session().manager.streams,
				source.stream,
				source.sequence,
			);

			return !duplicate;
		});
	}
}
