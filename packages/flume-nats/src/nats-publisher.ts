import {
	Bytes,
	EventId,
	FlumeInstance,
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
	foundNoStream,
	reachedStreamLimit,
	streamIsMissing,
} from "./publish-failure";
import { repeatedWhileInProcess } from "./repeated-while-in-process";

export interface NatsPublisherOptions {
	/** The session open now, or `undefined` while the broker has none. */
	readonly session: () => NatsSession | undefined;
	readonly deduplication: boolean;
	readonly instance: Pick<FlumeInstance, "clock" | "random">;
}

export class NatsPublisher implements Publisher {
	constructor(private readonly options: NatsPublisherOptions) {}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		const session = this.options.session();
		if (session === undefined)
			throw new PublishRefusedError("disconnected", eventId);

		const stream = topicStreamName(topic);
		const expectations = {
			expect: { streamName: stream },
			...(this.options.deduplication && { msgID: messageId(eventId) }),
		};

		try {
			await repeatedWhileInProcess(async (timeout) => {
				if (!session.state.connected)
					throw new PublishRefusedError("disconnected", eventId);

				await session.client.publish(topicSubject(topic), body, {
					...expectations,
					timeout,
				});
			}, this.options.instance);
		} catch (cause) {
			throw await publishFailure(session, { stream, eventId }, cause);
		}
	}
}

function messageId({ producer, value }: EventId): string {
	return `${producer}:${value}`;
}

/** The error a publish that failed with `cause` rejects with, once what it sent has left the client or was discarded with its connection. */
async function publishFailure(
	{ connection, manager }: NatsSession,
	{ stream, eventId }: { readonly stream: string; readonly eventId: EventId },
	cause: unknown,
): Promise<unknown> {
	if (cause instanceof PublishRefusedError) return cause;

	if (deniedPermission(cause))
		return new PublishRejectedError("permission", eventId, cause);

	if (reachedStreamLimit(cause))
		return new PublishRefusedError("full", eventId, cause);

	if (foundNoStream(cause)) {
		if (await streamIsMissing(manager.streams, stream))
			return new PublishRejectedError("lost", eventId, cause);

		return new PublishRefusedError("unavailable", eventId, cause);
	}

	await Promise.allSettled([flushed(connection)]);

	return cause;
}
