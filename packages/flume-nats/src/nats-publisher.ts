import {
	Bytes,
	EventId,
	Publisher,
	PublishRefusedError,
	PublishRejectedError,
	Topic,
} from "@joaofnds/flume";
import { flushed } from "./flushed";
import { NatsSession } from "./jetstream-session";
import { topicStreamName, topicSubject } from "./nats-names";
import {
	deniedPermission,
	foundNoResponder,
	reachedServerLimit,
	reachedStreamLimit,
} from "./publish-failure";
import { StreamPublisher } from "./stream-publisher";

type PublishingConnection = Pick<NatsSession["connection"], "flush" | "closed">;

export interface NatsPublisherOptions {
	readonly maybeSession: () =>
		| {
				readonly connection: PublishingConnection;
				readonly state: { readonly connected: boolean };
		  }
		| undefined;
	readonly streams: Pick<StreamPublisher, "publish">;
	readonly deduplication: boolean;
}

export class NatsPublisher implements Publisher {
	constructor(private readonly options: NatsPublisherOptions) {}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		const { streams, deduplication } = this.options;
		const session = this.options.maybeSession();
		if (!session?.state.connected) {
			throw new PublishRefusedError("disconnected", eventId);
		}

		try {
			await streams.publish({
				stream: topicStreamName(topic),
				subject: topicSubject(topic),
				body,
				...(deduplication && { messageId: messageIdOf(eventId) }),
				signals: [],
				lost: (cause) => new PublishRejectedError("lost", eventId, cause),
			});
		} catch (cause) {
			throw await publishFailure(session.connection, eventId, cause);
		}
	}
}

function messageIdOf({ producer, value }: EventId): string {
	return `${producer}:${value}`;
}

async function publishFailure(
	connection: PublishingConnection,
	eventId: EventId,
	cause: unknown,
): Promise<unknown> {
	if (cause instanceof PublishRejectedError) return cause;

	if (deniedPermission(cause)) {
		return new PublishRejectedError("permission", eventId, cause);
	}

	if (reachedStreamLimit(cause) || reachedServerLimit(cause)) {
		return new PublishRefusedError("full", eventId, cause);
	}

	if (foundNoResponder(cause)) {
		return new PublishRefusedError("unavailable", eventId, cause);
	}

	await Promise.allSettled([flushed(connection)]);

	return cause;
}
