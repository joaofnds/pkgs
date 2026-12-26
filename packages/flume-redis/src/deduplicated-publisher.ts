import {
	Bytes,
	EmittedEvent,
	EventId,
	MAX_PUBLISH_DEADLINE_MS,
	PublishRefusedError,
	PublishRejectedError,
	Topic,
	UnreadableRecordEntryError,
} from "@joaofnds/flume";
import { FlumeInstance, Publisher, TopicEntry } from "@joaofnds/flume/adapter";
import { MultiErrorReply } from "redis";

import { asBuffer } from "./as-buffer";
import { DeduplicationWaitExceededError } from "./deduplication-wait-exceeded-error";
import { publishFailureOf } from "./publish-failure";
import { readStoredEntry } from "./read-stored-entry";
import { RedisConfirmation } from "./redis-broker-options";
import { RedisConnection } from "./redis-connection";
import { RedisDeduplicationPool } from "./redis-deduplication-pool";
import {
	ENVELOPE_FIELD,
	publishMarkerKey,
	topicEntryKey,
	topicStreamKey,
} from "./redis-keys";
import { RedisLink } from "./redis-link";
import { untilCommitted } from "./until-committed";
import { confirmationOf } from "./write-confirmation";

interface Emit {
	readonly stream: string;
	readonly entry: string;
	readonly marker: string;
	readonly fields: Record<string, Buffer>;
	readonly event: EmittedEvent;
}

export interface DeduplicatedPublisherOptions {
	readonly links: readonly RedisLink<RedisConnection>[];
	readonly confirm: RedisConfirmation;
	readonly instance: Pick<FlumeInstance, "clock" | "random">;
}

export class DeduplicatedPublisher implements Publisher {
	private readonly pool: RedisDeduplicationPool<RedisLink<RedisConnection>>;
	private readonly confirm: RedisConfirmation;
	private readonly instance: Pick<FlumeInstance, "clock" | "random">;

	constructor(options: DeduplicatedPublisherOptions) {
		this.pool = new RedisDeduplicationPool({
			links: options.links,
			clock: options.instance.clock,
			waitLimitMs: MAX_PUBLISH_DEADLINE_MS,
		});
		this.confirm = options.confirm;
		this.instance = options.instance;
	}

	publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		const event: EmittedEvent = { topic, eventId };
		const emit: Emit = {
			stream: topicStreamKey(topic),
			entry: topicEntryKey(topic),
			marker: publishMarkerKey(topic, eventId),
			fields: { [ENVELOPE_FIELD]: asBuffer(body) },
			event,
		};

		return this.pool
			.run(async (link) => {
				await this.store(link, emit);
				await confirmationOf(link.connection, this.confirm).confirmed(event);
			})
			.catch((cause: unknown) => {
				if (cause instanceof DeduplicationWaitExceededError) {
					throw new PublishRefusedError("unavailable", event, cause);
				}

				throw cause;
			});
	}

	private async store(
		link: RedisLink<RedisConnection>,
		emit: Emit,
	): Promise<void> {
		const { clock, random } = this.instance;
		try {
			await untilCommitted(() => storeOnce(link, emit), {
				clock,
				random,
				signals: [],
			});
		} catch (cause) {
			throw rejectionOf(cause, emit.event);
		}
	}
}

async function storeOnce(
	link: RedisLink<RedisConnection>,
	emit: Emit,
): Promise<void> {
	if (!link.isOpen) throw new PublishRefusedError("disconnected", emit.event);

	const [, streamType, stored, marker] = await Promise.all([
		link.connection.watch([emit.marker, emit.entry]),
		link.connection.type(emit.stream),
		readStoredEntry(link.connection, emit.entry),
		link.connection.get(emit.marker),
	]);
	if (stored.kind === "absent") {
		throw new PublishRejectedError("lost", emit.event);
	}

	const entry = TopicEntry.decode(stored.bytes);
	if (entry.state === "retired") {
		throw new PublishRejectedError("retired", emit.event);
	}

	if (streamType !== "stream") {
		throw new PublishRejectedError("lost", emit.event);
	}

	if (marker === null) {
		await appendWithMarker(
			link.connection,
			emit,
			entry.settings.deduplicationWindowMs,
		);
	} else {
		await markAgainForConfirmation(link.connection, emit);
	}
}

async function markAgainForConfirmation(
	connection: RedisConnection,
	{ marker }: Emit,
): Promise<void> {
	await connection.multi().set(marker, "1", { expiration: "KEEPTTL" }).exec();
}

async function appendWithMarker(
	connection: RedisConnection,
	emit: Emit,
	windowMs: number,
): Promise<void> {
	let refusal: unknown;

	try {
		const [id] = await connection
			.multi()
			.xAddNoMkStream(emit.stream, "*", emit.fields)
			.set(emit.marker, "1", { expiration: { type: "PX", value: windowMs } })
			.exec();
		if (id !== null) return;
	} catch (cause) {
		if (!(cause instanceof MultiErrorReply)) throw cause;

		[refusal] = cause.errors();
	}

	// Left in place, the marker would answer a retry as stored.
	await connection.del(emit.marker);

	throw new PublishRejectedError("lost", emit.event, refusal);
}

function rejectionOf(cause: unknown, event: EmittedEvent): unknown {
	if (cause instanceof UnreadableRecordEntryError) {
		return new PublishRejectedError(cause.reason, event, cause);
	}

	return publishFailureOf(cause, event);
}
