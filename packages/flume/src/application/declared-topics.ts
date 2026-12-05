import { EventId } from "../domain/event-id";
import { InvalidRecordEntryError } from "../domain/invalid-record-entry-error";
import { Topic } from "../domain/topic";
import { TopologyEntry, TopologyEntryState } from "../domain/topology-entry";
import { UnsupportedRecordVersionError } from "../domain/unsupported-record-version-error";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { PublishRejectedError } from "../ports/publish-rejected-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { StoredEntry, TopologyStore } from "../ports/topology-store";

type TopicEntryState = "undeclared" | TopologyEntryState;

export class DeclaredTopics {
	private readonly known = new Set<string>();

	constructor(private readonly store: TopologyStore) {}

	add(topic: Topic): void {
		this.known.add(topic.key());
	}

	forget(topic: Topic): void {
		this.known.delete(topic.key());
	}

	declared(topic: Topic): boolean {
		return this.known.has(topic.key());
	}

	async confirm(topic: Topic, eventId: EventId): Promise<void> {
		const state = await this.state(topic, eventId);
		if (state === "undeclared")
			throw new PublishRejectedError("not-declared", eventId);
		if (state === "retired") throw new PublishRejectedError("retired", eventId);

		this.add(topic);
	}

	async explainLoss(
		topic: Topic,
		loss: PublishRejectedError,
	): Promise<PublishRejectedError> {
		try {
			if ((await this.state(topic, loss.eventId)) !== "retired") return loss;
		} catch {
			return loss;
		}

		this.forget(topic);
		return new PublishRejectedError("retired", loss.eventId);
	}

	private async state(
		topic: Topic,
		eventId: EventId,
	): Promise<TopicEntryState> {
		const entry = await this.read(topic, eventId);
		if (entry.kind === "absent") return "undeclared";

		try {
			return TopologyEntry.decode(entry.bytes, "topic").state;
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
			if (!(cause instanceof TopologyReadRefusedError))
				throw new PublishRefusedError("record-unavailable", eventId, cause);
			if (cause.reason === "permission")
				throw new PublishRejectedError("permission", eventId, cause.cause);

			throw new PublishRefusedError("disconnected", eventId, cause.cause);
		}
	}
}
