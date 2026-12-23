import { EventId } from "../domain/event-id";
import { Retention } from "../domain/retention";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { BrokerResource, BrokerSetting } from "../ports/topology-store";
import { GroupEntry } from "./fake-group";

/** The topics a fake server holds, each with its retention, its messages and the ids it deduplicates. */
export class FakeTopics {
	private readonly settings = new Map<string, readonly BrokerSetting[]>();
	private readonly retentions = new Map<string, Retention>();
	private readonly held = new Map<string, readonly GroupEntry[]>();
	private readonly lost = new Set<string>();
	private readonly emitMarkers = new Map<string, number>();

	constructor(private readonly options: { readonly capsEntries: boolean }) {}

	inspect(topic: Topic): BrokerResource {
		const settings = this.settings.get(topic.name);
		if (settings === undefined) return { kind: "absent" };

		return { kind: "present", settings };
	}

	create(topic: Topic, retention: Retention): void {
		this.lost.delete(topic.name);
		if (this.settings.has(topic.name)) return;

		this.settings.set(topic.name, []);
		this.retentions.set(topic.name, retention);
	}

	seed(topic: Topic, settings: readonly BrokerSetting[]): void {
		this.settings.set(topic.name, settings);
	}

	reconcile(topic: Topic, retention: Retention): void {
		this.retentions.set(topic.name, retention);
	}

	delete(topic: Topic): void {
		this.settings.delete(topic.name);
		this.retentions.delete(topic.name);
		this.held.delete(topic.name);
		this.lost.add(topic.name);
	}

	isLost(topic: Topic): boolean {
		return this.lost.has(topic.name);
	}

	removesAcknowledged(topic: Topic): boolean {
		return this.retentions.get(topic.name)?.strategy === "untilAcknowledged";
	}

	/** Whether storing `body` would take the topic past the limits it caps, as a server that discards new messages at its limits refuses them. */
	isFull(topic: Topic, body: Bytes): boolean {
		const retention = this.retentions.get(topic.name);
		const held = this.messages(topic);
		const bytes = held.reduce((total, entry) => total + entry.body.length, 0);
		const maxEntries = this.options.capsEntries
			? retention?.maxEntries
			: undefined;

		return (
			held.length >= (maxEntries ?? Infinity) ||
			bytes + body.length > (retention?.maxBytes ?? Infinity)
		);
	}

	messages(topic: Topic): readonly GroupEntry[] {
		return this.held.get(topic.name) ?? [];
	}

	keep(topic: Topic, entry: GroupEntry): void {
		this.held.set(topic.name, [...this.messages(topic), entry]);
	}

	remove(topic: Topic, entryIds: ReadonlySet<string>): void {
		this.held.set(
			topic.name,
			this.messages(topic).filter(({ id }) => !entryIds.has(id)),
		);
	}

	/** Whether a deduplicating publish stored `eventId` on `topic` less than its deduplication window before `nowMs`. */
	storedWithinWindow(topic: Topic, eventId: EventId, nowMs: number): boolean {
		const expiresAt = this.emitMarkers.get(emitKey(topic, eventId));

		return expiresAt !== undefined && nowMs < expiresAt;
	}

	markStored(topic: Topic, eventId: EventId, expiresAtMs: number): void {
		this.emitMarkers.set(emitKey(topic, eventId), expiresAtMs);
	}
}

function emitKey(topic: Topic, eventId: EventId): string {
	return JSON.stringify([topic.name, eventId.producer, eventId.value]);
}
