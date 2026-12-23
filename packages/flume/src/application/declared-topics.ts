import { EventId } from "../domain/event-id";
import { InvalidRecordEntryError } from "../domain/invalid-record-entry-error";
import { Topic } from "../domain/topic";
import { TopicSettings, TopologyEntry } from "../domain/topology-entry";
import { UnsupportedRecordVersionError } from "../domain/unsupported-record-version-error";
import { Clock } from "../ports/clock";
import { PublishRejectedError } from "../ports/publish-rejected-error";
import { StoredEntry, TopologyStore } from "../ports/topology-store";
import { publishFailureOfRead } from "./publish-failure-of-read";
import { RetentionSweeper } from "./retention-sweeper";
import { TopicCapacity } from "./topic-capacity";

export type TopicSweeps = Pick<RetentionSweeper, "track" | "govern">;

export class DeclaredTopics {
	private readonly known = new Map<string, Topic>();
	private readonly capacity: TopicCapacity;

	constructor(
		private readonly store: TopologyStore,
		clock: Clock,
		private readonly sweeper: TopicSweeps,
	) {
		this.capacity = new TopicCapacity(store, clock);
	}

	add(topic: Topic): void {
		this.known.set(topic.key(), topic);
		this.sweeper.track(topic);
	}

	forget(topic: Topic): void {
		this.known.delete(topic.key());
	}

	declared(topic: Topic): boolean {
		return this.known.has(topic.key());
	}

	topics(): readonly Topic[] {
		return [...this.known.values()];
	}

	/** Takes each topic's retention as its record entry holds it. */
	govern(retentions: ReadonlyMap<string, TopicSettings>): void {
		this.capacity.govern(retentions);
		this.sweeper.govern(retentions);
	}

	async confirm(topic: Topic, eventId: EventId): Promise<void> {
		const entry = await this.entry(topic, eventId);
		if (entry === undefined)
			throw new PublishRejectedError("not-declared", eventId);

		if (entry.state === "retired")
			throw new PublishRejectedError("retired", eventId);

		if (entry.retention !== undefined)
			this.govern(new Map([[topic.key(), entry.retention]]));
		this.add(topic);
	}

	/** Whether flume, not the broker, refuses an emit past the topic's `maxEntries`. */
	caps(topic: Topic): boolean {
		return this.capacity.caps(topic);
	}

	/** Refuses the emit as `full` while the topic is at its recorded `maxEntries` on a broker that cannot cap it. */
	admit(topic: Topic, eventId: EventId): Promise<void> {
		return this.capacity.admit(topic, eventId);
	}

	async explainLoss(
		topic: Topic,
		loss: PublishRejectedError,
	): Promise<PublishRejectedError> {
		try {
			if ((await this.entry(topic, loss.eventId))?.state !== "retired")
				return loss;
		} catch {
			return loss;
		}

		this.forget(topic);

		return new PublishRejectedError("retired", loss.eventId);
	}

	private async entry(
		topic: Topic,
		eventId: EventId,
	): Promise<TopologyEntry | undefined> {
		const entry = await this.read(topic, eventId);
		if (entry.kind === "absent") return undefined;

		try {
			return TopologyEntry.decode(entry.bytes, "topic");
		} catch (cause) {
			if (cause instanceof InvalidRecordEntryError)
				throw new PublishRejectedError("invalid-record", eventId);

			if (cause instanceof UnsupportedRecordVersionError)
				throw new PublishRejectedError("unsupported-record-version", eventId);

			throw cause;
		}
	}

	private async read(topic: Topic, eventId: EventId): Promise<StoredEntry> {
		try {
			return await this.store.readEntry({ kind: "topic", topic });
		} catch (cause) {
			throw publishFailureOfRead(cause, eventId);
		}
	}
}
