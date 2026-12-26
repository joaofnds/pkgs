import {
	Bytes,
	EmittedEvent,
	EventId,
	PublishRefusedError,
	PublishRejectedError,
	Topic,
} from "@joaofnds/flume";
import { Publisher } from "@joaofnds/flume/adapter";

import { asBuffer } from "./as-buffer";
import { publishFailureOf } from "./publish-failure";
import { RedisConnection } from "./redis-connection";
import { ENVELOPE_FIELD, topicStreamKey } from "./redis-keys";
import { RedisLink } from "./redis-link";
import { Confirmation } from "./write-confirmation";

export class PlainPublisher implements Publisher {
	constructor(
		private readonly link: RedisLink<RedisConnection>,
		private readonly confirmation: Confirmation,
	) {}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		const event: EmittedEvent = { topic, eventId };

		if (!this.link.isOpen) {
			throw new PublishRefusedError("disconnected", event);
		}

		const id = await this.link.connection
			.xAddNoMkStream(topicStreamKey(topic), "*", {
				[ENVELOPE_FIELD]: asBuffer(body),
			})
			.catch((cause: unknown) => {
				throw publishFailureOf(cause, event);
			});
		if (id === null) throw new PublishRejectedError("lost", event);

		await this.confirmation.confirmed(event);
	}
}
