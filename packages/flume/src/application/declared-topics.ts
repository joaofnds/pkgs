import { Topic } from "../domain/topic";
import { TopicEntry, TopicSettings } from "../domain/topic-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { Clock } from "../ports/clock";
import { EmittedEvent } from "../ports/emitted-event";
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

	has(topic: Topic): boolean {
		return this.known.has(topic.name);
	}

	topics(): readonly Topic[] {
		return Array.from(this.known.values());
	}

	govern(topicSettings: ReadonlyMap<string, TopicSettings>): void {
		this.capacity.govern(topicSettings);
		this.sweeper.govern(topicSettings);
	}

	async confirm(event: EmittedEvent): Promise<void> {
		const entry = await this.maybeEntry(event);
		if (entry === undefined) {
			throw new PublishRejectedError("not-declared", event);
		}

		if (entry.state === "retired") {
			throw new PublishRejectedError("retired", event);
		}

		this.govern(new Map([[event.topic.name, entry.settings]]));
		this.add(event.topic);
	}

	caps(topic: Topic): boolean {
		return this.capacity.caps(topic);
	}

	admit(event: EmittedEvent): Promise<void> {
		return this.capacity.admit(event);
	}

	async explainLoss(
		event: EmittedEvent,
		loss: PublishRejectedError,
	): Promise<PublishRejectedError> {
		const recorded = await this.recordedState(event);
		if (recorded === "active" || recorded === "unknown") return loss;

		this.forget(event.topic);

		return new PublishRejectedError(recorded, event);
	}

	private async recordedState(
		event: EmittedEvent,
	): Promise<"active" | "retired" | "not-declared" | "unknown"> {
		try {
			const entry = await this.maybeEntry(event);
			return entry?.state ?? "not-declared";
		} catch {
			return "unknown";
		}
	}

	private async maybeEntry(
		event: EmittedEvent,
	): Promise<TopicEntry | undefined> {
		const stored = await this.read(event);
		if (stored.kind === "absent") return undefined;

		try {
			return TopicEntry.decode(stored.bytes);
		} catch (cause) {
			if (cause instanceof UnreadableRecordEntryError) {
				throw new PublishRejectedError(cause.reason, event, cause);
			}

			throw cause;
		}
	}

	private async read(event: EmittedEvent): Promise<StoredEntry> {
		try {
			return await this.store.readEntry({ kind: "topic", topic: event.topic });
		} catch (cause) {
			throw publishFailureOfRead(cause, event);
		}
	}
}
