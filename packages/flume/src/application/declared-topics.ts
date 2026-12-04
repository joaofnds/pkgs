import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { PublishRejectedError } from "../ports/publish-rejected-error";
import { StoredEntry, TopologyStore } from "../ports/topology-store";

export class DeclaredTopics {
	private readonly known = new Set<string>();

	constructor(private readonly store: TopologyStore) {}

	add(topic: Topic): void {
		this.known.add(topic.key());
	}

	declared(topic: Topic): boolean {
		return this.known.has(topic.key());
	}

	async confirm(topic: Topic, eventId: EventId): Promise<void> {
		const entry = await this.read(topic, eventId);
		if (entry.kind === "absent")
			throw new PublishRejectedError("not-declared", eventId);

		this.add(topic);
	}

	private async read(topic: Topic, eventId: EventId): Promise<StoredEntry> {
		try {
			return await this.store.readEntry({ kind: "topic", topic });
		} catch {
			throw new PublishRefusedError("disconnected", eventId);
		}
	}
}
