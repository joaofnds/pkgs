import {
	Bytes,
	Clock,
	EventId,
	MAX_PUBLISH_DEADLINE_MS,
	Publisher,
	PublishRefusedError,
	PublishRejectedError,
	PublishUnknownError,
	Topic,
	TopologyEntry,
	TopologyReadRefusedError,
	UnreadableRecordEntryError,
} from "@joaofnds/flume";
import { WatchError } from "redis";
import { asBuffer } from "./as-buffer";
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
import { confirmationOf } from "./write-confirmation";

interface Emit {
	readonly stream: string;
	readonly entry: string;
	readonly marker: string;
	readonly fields: Record<string, Buffer>;
	readonly eventId: EventId;
}

export interface DeduplicatedPublisherOptions {
	readonly links: readonly RedisLink<RedisConnection>[];
	readonly confirm: RedisConfirmation;
	readonly clock: Clock;
}

/**
 * Stores an event once per namespace and event id within its topic's
 * deduplication window, on a connection no other `WATCH` shares. An emit
 * whose `EXEC` another write aborted starts again from the `WATCH`, until
 * the longest publish deadline has passed since its first attempt.
 */
export class DeduplicatedPublisher implements Publisher {
	private readonly pool: RedisDeduplicationPool<RedisLink<RedisConnection>>;
	private readonly confirm: RedisConfirmation;
	private readonly clock: Clock;

	constructor(options: DeduplicatedPublisherOptions) {
		this.pool = new RedisDeduplicationPool(options.links);
		this.confirm = options.confirm;
		this.clock = options.clock;
	}

	publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		const emit: Emit = {
			stream: topicStreamKey(topic),
			entry: topicEntryKey(topic),
			marker: publishMarkerKey(topic, eventId),
			fields: { [ENVELOPE_FIELD]: asBuffer(body) },
			eventId,
		};

		return this.pool.run(async (link) => {
			await this.store(link, emit);
			await confirmationOf(link.connection, this.confirm).confirmed(eventId);
		});
	}

	private async store(
		link: RedisLink<RedisConnection>,
		emit: Emit,
	): Promise<void> {
		const startedAt = this.clock.monotonicNow();

		while (!(await attempt(link, emit)))
			if (this.clock.monotonicNow() - startedAt >= MAX_PUBLISH_DEADLINE_MS)
				throw new PublishUnknownError("deadline", emit.eventId);
	}
}

async function attempt(
	link: RedisLink<RedisConnection>,
	emit: Emit,
): Promise<boolean> {
	try {
		return await storeOnce(link, emit);
	} catch (cause) {
		throw rejectionOf(cause, emit.eventId);
	}
}

async function storeOnce(
	link: RedisLink<RedisConnection>,
	emit: Emit,
): Promise<boolean> {
	if (!link.isOpen) throw new PublishRefusedError("disconnected", emit.eventId);

	const { connection } = link;

	await connection.watch([emit.marker, emit.entry]);
	const [streamType, stored, marker] = await Promise.all([
		connection.type(emit.stream),
		readStoredEntry(connection, emit.entry),
		connection.get(emit.marker),
	]);
	if (stored.kind === "absent")
		throw new PublishRejectedError("lost", emit.eventId);

	const entry = TopologyEntry.decode(stored.bytes, "topic");
	if (entry.state === "retired")
		throw new PublishRejectedError("retired", emit.eventId);

	if (entry.retention === undefined)
		throw new PublishRejectedError("invalid-record", emit.eventId);

	if (streamType !== "stream")
		throw new PublishRejectedError("lost", emit.eventId);

	if (marker !== null) return markedAgainForConfirmation(connection, emit);

	return appendedWithMarker(
		connection,
		emit,
		entry.retention.deduplicationWindowMs,
	);
}

async function markedAgainForConfirmation(
	connection: RedisConnection,
	emit: Emit,
): Promise<boolean> {
	const rewritten = await connection.set(emit.marker, "1", {
		condition: "XX",
		expiration: "KEEPTTL",
	});

	await connection.unwatch();

	return rewritten !== null;
}

async function appendedWithMarker(
	connection: RedisConnection,
	emit: Emit,
	windowMs: number,
): Promise<boolean> {
	let id: unknown;
	try {
		[id] = await connection
			.multi()
			.xAddNoMkStream(emit.stream, "*", emit.fields)
			.set(emit.marker, "1", { expiration: { type: "PX", value: windowMs } })
			.exec();
	} catch (cause) {
		if (cause instanceof WatchError) return false;

		throw cause;
	}
	if (id !== null) return true;

	await connection.del(emit.marker);

	throw new PublishRejectedError("lost", emit.eventId);
}

function rejectionOf(cause: unknown, eventId: EventId): unknown {
	if (
		cause instanceof PublishRejectedError ||
		cause instanceof PublishRefusedError
	)
		return cause;

	if (cause instanceof UnreadableRecordEntryError)
		return new PublishRejectedError(cause.reason, eventId, cause);

	if (
		cause instanceof TopologyReadRefusedError &&
		cause.reason === "permission"
	)
		return new PublishRejectedError("permission", eventId, cause.cause);

	return publishFailureOf(cause, eventId);
}
