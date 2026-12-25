import { EventId } from "../domain/event-id";
import { Retention } from "../domain/retention";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import {
	BrokerResource,
	BrokerSetting,
	PresentTopic,
} from "../ports/topology-store";
import { GroupEntry } from "./fake-group";

export interface TopicCaps {
	readonly capsBytes: boolean;
	readonly capsEntries: boolean;
}

export class FakeTopics {
	private readonly settings = new Map<string, readonly BrokerSetting[]>();
	private readonly retentions = new Map<string, Retention>();
	private readonly held = new Map<string, readonly GroupEntry[]>();
	private readonly emitMarkers = new Map<string, number>();

	constructor(private readonly options: TopicCaps) {}

	inspect(topic: Topic): BrokerResource {
		const settings = this.settings.get(topic.name);
		if (settings === undefined) return { kind: "absent" };

		return { kind: "present", settings };
	}

	create(topic: Topic, retention: Retention): PresentTopic {
		const settings = this.settingsOf(topic);

		this.settings.set(topic.name, settings);
		if (!this.retentions.has(topic.name)) {
			this.retentions.set(topic.name, retention);
		}

		return { kind: "present", settings };
	}

	seed(topic: Topic, settings: readonly BrokerSetting[]): void {
		this.settings.set(topic.name, settings);
	}

	reconcile(topic: Topic, retention: Retention): void {
		const settings = this.settings.get(topic.name);
		if (settings === undefined) return;

		this.settings.set(
			topic.name,
			settings.map((setting) => ({ ...setting, actual: setting.declared })),
		);
		this.retentions.set(topic.name, retention);
	}

	delete(topic: Topic): void {
		this.settings.delete(topic.name);
		this.retentions.delete(topic.name);
		this.held.delete(topic.name);
	}

	has(topic: Topic): boolean {
		return this.settings.has(topic.name);
	}

	removesAcknowledged(topic: Topic): boolean {
		return this.retentions.get(topic.name)?.strategy === "untilAcknowledged";
	}

	isFull(topic: Topic, body: Bytes): boolean {
		const retention = this.retentions.get(topic.name);
		if (retention === undefined) return false;

		const { maxEntries = Infinity, maxBytes = Infinity } = retention;
		const held = this.messages(topic);
		const bytes = held.reduce((total, entry) => total + entry.body.length, 0);

		return (
			(this.options.capsEntries && held.length >= maxEntries) ||
			(this.options.capsBytes && bytes + body.length > maxBytes)
		);
	}

	messages(topic: Topic): readonly GroupEntry[] {
		const held = this.held.get(topic.name);
		if (held === undefined) return [];

		return held;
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

	storedWithinWindow(topic: Topic, eventId: EventId, nowMs: number): boolean {
		const expiresAt = this.emitMarkers.get(emitKey(topic, eventId));

		return expiresAt !== undefined && nowMs < expiresAt;
	}

	markStored(topic: Topic, eventId: EventId, expiresAtMs: number): void {
		this.emitMarkers.set(emitKey(topic, eventId), expiresAtMs);
	}

	private settingsOf(topic: Topic): readonly BrokerSetting[] {
		const settings = this.settings.get(topic.name);
		if (settings === undefined) return [];

		return settings;
	}
}

function emitKey(topic: Topic, eventId: EventId): string {
	return JSON.stringify([topic.name, eventId.producer, eventId.value]);
}
