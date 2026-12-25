import {
	Bytes,
	EmittedEvent,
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
	maybeNoResponders,
	reachedServerLimit,
	reachedStreamLimit,
} from "./request-failures";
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
		const event: EmittedEvent = { topic, eventId };
		const { streams, deduplication } = this.options;
		const session = this.options.maybeSession();
		if (!session?.state.connected) {
			throw new PublishRefusedError("disconnected", event);
		}

		try {
			await streams.publish({
				stream: topicStreamName(topic),
				subject: topicSubject(topic),
				body,
				...(deduplication && { messageId: messageIdOf(eventId) }),
				signals: [],
				lost: (cause) => new PublishRejectedError("lost", event, cause),
			});
		} catch (cause) {
			throw await publishFailure(session.connection, event, cause);
		}
	}
}

function messageIdOf({ producer, value }: EventId): string {
	return `${producer}:${value}`;
}

async function publishFailure(
	connection: PublishingConnection,
	event: EmittedEvent,
	cause: unknown,
): Promise<unknown> {
	if (cause instanceof PublishRejectedError) return cause;

	if (deniedPermission(cause)) {
		return new PublishRejectedError("permission", event, cause);
	}

	if (reachedStreamLimit(cause) || reachedServerLimit(cause)) {
		return new PublishRefusedError("full", event, cause);
	}

	if (maybeNoResponders(cause) !== undefined) {
		return new PublishRefusedError("unavailable", event, cause);
	}

	await Promise.allSettled([flushed(connection)]);

	return cause;
}
