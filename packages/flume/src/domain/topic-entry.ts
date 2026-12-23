import { isDeduplicationWindow } from "./deduplication-window";
import { InvalidRecordEntryError } from "./invalid-record-entry-error";
import {
	isRetentionAge,
	isRetentionLimit,
	RetentionStrategy,
} from "./retention";
import { TopicDeclaration } from "./topic-declaration";
import {
	declaredProps,
	decodedProps,
	EntryFields,
	TopologyEntry,
} from "./topology-entry";
import { TopologyMismatchError } from "./topology-mismatch-error";

export type TopicSettings = {
	readonly strategy: RetentionStrategy;
	readonly maxAgeMs: number;
	readonly deduplicationWindowMs: number;
	readonly maxEntries?: number;
	readonly maxBytes?: number;
};

export class TopicEntry extends TopologyEntry<TopicSettings> {
	static of(
		{ owner, retention, deduplicationWindowMs }: TopicDeclaration,
		declaredAt: number,
	): TopicEntry {
		const { strategy, maxAgeMs } = retention;

		return new TopicEntry(
			declaredProps({
				owner,
				declaredAt,
				settings: withLimits(
					{ strategy, maxAgeMs, deduplicationWindowMs },
					retention,
				),
			}),
		);
	}

	static decode(bytes: Uint8Array): TopicEntry {
		return new TopicEntry(decodedProps(bytes, decodeSettings));
	}

	canStartFromRetained(): boolean {
		return this.settings.strategy === "window";
	}

	retire(): TopicEntry {
		return new TopicEntry({ ...this.props(), state: "retired" });
	}

	requireSameStrategy(declared: TopologyEntry<TopicSettings>): void {
		const { strategy } = this.settings;
		if (strategy !== declared.settings.strategy)
			throw new TopologyMismatchError({
				field: "strategy",
				requirement: `the recorded ${strategy}, since a topic that needs another strategy is a new topic`,
			});
	}

	reconciledTo(declared: TopologyEntry<TopicSettings>): TopicEntry {
		this.requireSameStrategy(declared);

		return new TopicEntry({ ...this.props(), settings: declared.settings });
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
		(strategy === "untilAcknowledged" || strategy === "window") &&
		isRetentionAge(maxAgeMs) &&
		isDeduplicationWindow(deduplicationWindowMs, maxAgeMs) &&
		isAbsentOrLimit(maxEntries) &&
		isAbsentOrLimit(maxBytes)
	)
		return withLimits(
			{ strategy, maxAgeMs, deduplicationWindowMs },
			{ maxEntries, maxBytes },
		);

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
