import { isDeduplicationWindow } from "./deduplication-window";
import { InvalidRecordEntryError } from "./invalid-record-entry-error";
import {
	isRetentionAge,
	isRetentionLimit,
	isRetentionStrategy,
	Retention,
	RetentionStrategy,
} from "./retention";
import { Topic } from "./topic";
import { TopicDeclaration } from "./topic-declaration";
import {
	declaredProps,
	decodedProps,
	EntryFields,
	OwnedSettings,
	TopologyEntry,
} from "./topology-entry";
import { TopologyMismatchError } from "./topology-mismatch-error";
import { describeTarget } from "./topology-target";

export type TopicSettings = {
	readonly strategy: RetentionStrategy;
	readonly maxAgeMs: number;
	readonly deduplicationWindowMs: number;
	readonly maxEntries?: number;
	readonly maxBytes?: number;
};

export class TopicEntry extends TopologyEntry<TopicSettings> {
	static of(declaration: TopicDeclaration, declaredAt: number): TopicEntry {
		return new TopicEntry(
			declaredProps({ ...TopicEntry.declaredBy(declaration), declaredAt }),
		);
	}

	static declaredBy(
		declaration: TopicDeclaration,
	): OwnedSettings<TopicSettings> {
		return {
			owner: declaration.owner,
			settings: TopicEntry.settingsOf(declaration),
		};
	}

	static settingsOf({
		retention,
		deduplicationWindowMs,
	}: TopicDeclaration): TopicSettings {
		const { strategy, maxAgeMs } = retention;
		return withLimits({ strategy, maxAgeMs, deduplicationWindowMs }, retention);
	}

	static decode(bytes: Uint8Array): TopicEntry {
		return new TopicEntry(decodedProps(bytes, decodeSettings));
	}

	declarationOf(topic: Topic): TopicDeclaration {
		const { strategy, deduplicationWindowMs, ...limits } = this.settings;

		return new TopicDeclaration({
			topic,
			owner: this.owner,
			retention: Retention[strategy](limits),
			deduplicationWindowMs,
		});
	}

	retire(): TopicEntry {
		return new TopicEntry({ ...this.props(), state: "retired" });
	}

	requireSameStrategy({ topic, retention }: TopicDeclaration): void {
		if (this.settings.strategy !== retention.strategy) {
			throw new TopologyMismatchError({
				field: "topic.retention",
				requirement: `${this.settings.strategy} on ${describeTarget({ topic: topic.name })}, as its record entry holds, since a topic that needs another strategy is a new topic`,
			});
		}
	}

	reconciledTo(declaration: TopicDeclaration): TopicEntry {
		this.requireSameStrategy(declaration);
		return new TopicEntry({
			...this.props(),
			settings: TopicEntry.settingsOf(declaration),
		});
	}
}

function decodeSettings({
	strategy,
	maxAgeMs,
	deduplicationWindowMs,
	maxEntries,
	maxBytes,
}: EntryFields): TopicSettings {
	if (
		isRetentionStrategy(strategy) &&
		isRetentionAge(maxAgeMs) &&
		isDeduplicationWindow(deduplicationWindowMs, { maxAgeMs }) &&
		isAbsentOrLimit(maxEntries) &&
		isAbsentOrLimit(maxBytes)
	) {
		return withLimits(
			{ strategy, maxAgeMs, deduplicationWindowMs },
			{ maxEntries, maxBytes },
		);
	}

	throw new InvalidRecordEntryError("settings");
}

function withLimits(
	settings: TopicSettings,
	{
		maxEntries,
		maxBytes,
	}: { readonly maxEntries?: number; readonly maxBytes?: number },
): TopicSettings {
	return {
		...settings,
		...(maxEntries === undefined ? {} : { maxEntries }),
		...(maxBytes === undefined ? {} : { maxBytes }),
	};
}

function isAbsentOrLimit(value: unknown): value is number | undefined {
	return value === undefined || isRetentionLimit(value);
}
