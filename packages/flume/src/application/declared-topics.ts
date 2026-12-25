import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { TopicEntry, TopicSettings } from "../domain/topic-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { Clock } from "../ports/clock";
import { PublishRejectedError } from "../ports/publish-rejected-error";
import { StoredEntry, TopologyStore } from "../ports/topology-store";
import { publishFailureOfRead } from "./publish-failure-of-read";
import { RetentionSweeper } from "./retention-sweeper";
import { TopicCapacity } from "./topic-capacity";

export type TopicSweeps = Pick<RetentionSweeper, "govern">;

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
		this.known.set(topic.name, topic);
	}

	forget(topic: Topic): void {
		this.known.delete(topic.name);
	}

	declared(topic: Topic): boolean {
		return this.known.has(topic.name);
	}

	topics(): readonly Topic[] {
		return Array.from(this.known.values());
	}

	govern(retentions: ReadonlyMap<string, TopicSettings>): void {
		this.capacity.govern(retentions);
		this.sweeper.govern(retentions);
	}

	async confirm(topic: Topic, eventId: EventId): Promise<void> {
		const entry = await this.maybeEntry(topic, eventId);
		if (entry === undefined) {
			throw new PublishRejectedError("not-declared", eventId);
		}

		if (entry.state === "retired") {
			throw new PublishRejectedError("retired", eventId);
		}

		this.govern(new Map([[topic.name, entry.settings]]));
		this.add(topic);
	}

	caps(topic: Topic): boolean {
		return this.capacity.caps(topic);
	}

	admit(topic: Topic, eventId: EventId): Promise<void> {
		return this.capacity.admit(topic, eventId);
	}

	async explainLoss(
		topic: Topic,
		loss: PublishRejectedError,
	): Promise<PublishRejectedError> {
		const recorded = await this.recorded(topic, loss.eventId);
		if (recorded === "active" || recorded === "unknown") return loss;

		this.forget(topic);

		return new PublishRejectedError(recorded, loss.eventId);
	}

	private async recorded(
		topic: Topic,
		eventId: EventId,
	): Promise<"active" | "retired" | "not-declared" | "unknown"> {
		try {
			const entry = await this.maybeEntry(topic, eventId);
			return entry?.state ?? "not-declared";
		} catch {
			return "unknown";
		}
	}

	private async maybeEntry(
		topic: Topic,
		eventId: EventId,
	): Promise<TopicEntry | undefined> {
		const stored = await this.read(topic, eventId);
		if (stored.kind === "absent") return undefined;

		try {
			return TopicEntry.decode(stored.bytes);
		} catch (cause) {
			if (cause instanceof UnreadableRecordEntryError) {
				throw new PublishRejectedError(cause.reason, eventId, cause);
			}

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
