import { Bytes, TopologyLostError } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";

import { deleteParked } from "./delete-parked";
import { JetStreamSession } from "./jetstream-session";
import {
	redriveMessageId,
	redriveStreamName,
	redriveSubject,
	StoredMessage,
} from "./nats-names";
import { StreamPublisher } from "./stream-publisher";
import { topologyWrite } from "./topology-refusal";

export interface RedriveMove {
	readonly subscription: SubscriptionAddress;
	readonly envelope: Bytes;
	readonly source: StoredMessage;
}

export class RedriveMoves {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly streams: StreamPublisher,
	) {}

	run({ subscription, envelope, source }: RedriveMove): Promise<boolean> {
		return topologyWrite(async () => {
			const published = await this.streams.publish({
				stream: redriveStreamName(subscription.topic),
				subject: redriveSubject(subscription),
				body: envelope,
				messageId: redriveMessageId(source),
				signals: [],
				lost: (cause) => new TopologyLostError({ lost: ["messages"], cause }),
			});

			await deleteParked(
				this.session().manager.streams,
				source.stream,
				source.sequence,
			);

			return !published.duplicate;
		});
	}
}
