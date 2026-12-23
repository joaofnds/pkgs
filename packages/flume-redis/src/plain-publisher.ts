import {
	Bytes,
	EventId,
	Publisher,
	PublishRefusedError,
	PublishRejectedError,
	Topic,
} from "@joaofnds/flume";
import { asBuffer } from "./as-buffer";
import { publishFailureOf } from "./publish-failure";
import { RedisConnection } from "./redis-connection";
import { ENVELOPE_FIELD, topicStreamKey } from "./redis-keys";
import { RedisLink } from "./redis-link";
import { Confirmation } from "./write-confirmation";

/** Stores every emit, on one connection all of them share. */
export class PlainPublisher implements Publisher {
	constructor(
		private readonly link: RedisLink<RedisConnection>,
		private readonly confirmation: Confirmation,
	) {}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		if (!this.link.isOpen)
			throw new PublishRefusedError("disconnected", eventId);

		const id = await this.link.connection
			.xAddNoMkStream(topicStreamKey(topic), "*", {
				[ENVELOPE_FIELD]: asBuffer(body),
			})
			.catch((cause: unknown) => {
				throw publishFailureOf(cause, eventId);
			});
		if (id === null) throw new PublishRejectedError("lost", eventId);

		await this.confirmation.confirmed(eventId);
	}
}
