import {
	Bytes,
	EmittedEvent,
	EventId,
	PublishRefusedError,
	PublishRejectedError,
	Topic,
} from "@joaofnds/flume";
import { Publisher } from "@joaofnds/flume/adapter";

import { NatsSession } from "./jetstream-session";
import { topicStreamName, topicSubject } from "./nats-names";
import {
	deniedPermission,
	maybeNoResponders,
	reachedServerLimit,
	reachedStreamLimit,
} from "./request-failures";
import { StreamPublisher } from "./stream-publisher";

export interface PublishingSession {
	readonly connection: Pick<NatsSession["connection"], "flush">;
	readonly state: Pick<NatsSession["state"], "connected" | "onChange">;
}

export interface NatsPublisherOptions {
	readonly maybeSession: () => PublishingSession | undefined;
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
				messageId: deduplication ? messageIdOf(eventId) : undefined,
				signals: [],
				lost: (cause) => new PublishRejectedError("lost", event, cause),
			});
		} catch (cause) {
			const answer = maybeAnswer(event, cause);
			if (answer !== undefined) throw answer;

			await untilBytesLeave(session);

			throw cause;
		}
	}
}

function messageIdOf({ producer, value }: EventId): string {
	return `${producer}:${value}`;
}

function maybeAnswer(
	event: EmittedEvent,
	cause: unknown,
): PublishRefusedError | PublishRejectedError | undefined {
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

	return undefined;
}

/** An unanswered publish may still sit in the driver's buffer, and its emit counts against the publish window until it leaves. */
async function untilBytesLeave({
	connection,
	state,
}: PublishingSession): Promise<void> {
	const changed = Promise.withResolvers<void>();
	const stopWatching = state.onChange(changed.resolve);

	await Promise.allSettled([
		Promise.race([connection.flush(), changed.promise]),
	]);
	stopWatching();
}
