import { isDeduplicationWindow } from "./deduplication-window";
import { DeliveryMode } from "./delivery-mode";
import { InvalidRecordEntryError } from "./invalid-record-entry-error";
import { isName } from "./name";
import {
	isRetentionAge,
	isRetentionLimit,
	RetentionStrategy,
} from "./retention";
import { isMaxAttempts } from "./retry-policy";
import { isLeaseMs, isParkingAgeMs, Subscription } from "./subscription";
import { TopicDeclaration } from "./topic-declaration";
import { TopologyMismatchError } from "./topology-mismatch-error";
import { UnsupportedRecordVersionError } from "./unsupported-record-version-error";

export const TOPOLOGY_ENTRY_VERSION = 1;

export type TopologyEntryKind = "topic" | "subscription";

export type TopologyEntryState = "active" | "retired";

export interface SettingDifference {
	readonly field: string;
	readonly declared: string | number;
	readonly actual: string | number;
}

export type TopicSettings = {
	readonly strategy: RetentionStrategy;
	readonly maxAgeMs: number;
	readonly deduplicationWindowMs: number;
	readonly maxEntries?: number;
	readonly maxBytes?: number;
};

export type TopologyEntrySettings =
	| TopicSettings
	| {
			readonly delivery: DeliveryMode;
			readonly leaseMs: number;
			readonly maxAttempts: number;
			readonly parkingAgeMs: number;
	  };

type Fields = Readonly<Record<string, unknown>>;

type Settings = Readonly<Record<string, string | number | undefined>>;

interface TopologyEntryProps {
	readonly owner: string;
	readonly declaredAt: number;
	readonly state: TopologyEntryState;
	readonly settings: TopologyEntrySettings;
	readonly unknown?: {
		readonly entry: Fields;
		readonly settings: Fields;
	};
}

const NO_LIMIT = "none";

const NOTHING_UNKNOWN = Object.freeze({ entry: {}, settings: {} });

export class TopologyEntry {
	readonly owner: string;
	readonly declaredAt: number;
	readonly state: TopologyEntryState;
	readonly settings: TopologyEntrySettings;
	private readonly unknown: NonNullable<TopologyEntryProps["unknown"]>;

	private constructor(props: TopologyEntryProps) {
		if (!isServerTime(props.declaredAt))
			throw new RangeError(
				`declaredAt must be a server time in whole milliseconds, got ${props.declaredAt}`,
			);

		this.owner = props.owner;
		this.declaredAt = props.declaredAt;
		this.state = props.state;
		this.settings = props.settings;
		this.unknown = props.unknown ?? NOTHING_UNKNOWN;
		Object.freeze(this);
	}

	static forTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): TopologyEntry {
		return new TopologyEntry({
			owner: declaration.owner,
			declaredAt,
			state: "active",
			settings: topicSettings(declaration),
		});
	}

	static forSubscription(
		subscription: Subscription,
		declaredAt: number,
	): TopologyEntry {
		return new TopologyEntry({
			owner: subscription.namespace,
			declaredAt,
			state: "active",
			settings: {
				delivery: subscription.delivery,
				leaseMs: subscription.leaseMs,
				maxAttempts: subscription.retry.maxAttempts,
				parkingAgeMs: subscription.parkingAgeMs,
			},
		});
	}

	static decode(bytes: Uint8Array, kind: TopologyEntryKind): TopologyEntry {
		const value = parse(bytes);
		if (!isRecord(value)) throw new InvalidRecordEntryError("entry");

		const { version, owner, declaredAt, state, settings, ...entry } = value;
		if (
			typeof version !== "number" ||
			!Number.isSafeInteger(version) ||
			version < 1
		)
			throw new InvalidRecordEntryError("version");

		if (version !== TOPOLOGY_ENTRY_VERSION)
			throw new UnsupportedRecordVersionError(version);

		if (!isName(owner, "namespace")) throw new InvalidRecordEntryError("owner");

		if (!isServerTime(declaredAt))
			throw new InvalidRecordEntryError("declaredAt");

		if (state !== "active" && state !== "retired")
			throw new InvalidRecordEntryError("state");

		if (!isRecord(settings)) throw new InvalidRecordEntryError("settings");

		const known = decodeSettings(settings, kind);

		return new TopologyEntry({
			owner,
			declaredAt,
			state,
			settings: known,
			unknown: { entry, settings: without(settings, Object.keys(known)) },
		});
	}

	/** The topic's retention, which a subscription's entry does not hold. */
	get retention(): TopicSettings | undefined {
		return "maxAgeMs" in this.settings ? this.settings : undefined;
	}

	canStartFromRetained(): boolean {
		return "strategy" in this.settings && this.settings.strategy === "window";
	}

	retire(): TopologyEntry {
		return new TopologyEntry({ ...this.props(), state: "retired" });
	}

	requireSameStrategy(declared: TopologyEntry): void {
		if (
			"strategy" in this.settings &&
			"strategy" in declared.settings &&
			this.settings.strategy !== declared.settings.strategy
		)
			throw new TopologyMismatchError({
				field: "strategy",
				requirement: `the recorded ${this.settings.strategy}, since a topic that needs another strategy is a new topic`,
			});
	}

	reconciledTo(declared: TopologyEntry): TopologyEntry {
		this.requireSameStrategy(declared);
		if (
			"delivery" in this.settings &&
			"delivery" in declared.settings &&
			this.settings.delivery !== declared.settings.delivery
		)
			throw new TopologyMismatchError({
				field: "delivery",
				requirement: `the recorded ${this.settings.delivery}, since competing and broadcast positions are different broker resources`,
			});

		return new TopologyEntry({ ...this.props(), settings: declared.settings });
	}

	differencesFrom(declared: TopologyEntry): readonly SettingDifference[] {
		const recorded: Settings = this.settings;
		const own: Settings = declared.settings;
		const fields = new Set([...Object.keys(own), ...Object.keys(recorded)]);

		return [...fields]
			.filter((field) => recorded[field] !== own[field])
			.map((field) => ({
				field,
				declared: own[field] ?? NO_LIMIT,
				actual: recorded[field] ?? NO_LIMIT,
			}));
	}

	encode(): Uint8Array {
		return new TextEncoder().encode(
			JSON.stringify({
				...this.unknown.entry,
				version: TOPOLOGY_ENTRY_VERSION,
				owner: this.owner,
				declaredAt: this.declaredAt,
				state: this.state,
				settings: { ...this.unknown.settings, ...this.settings },
			}),
		);
	}

	private props(): TopologyEntryProps {
		return {
			owner: this.owner,
			declaredAt: this.declaredAt,
			state: this.state,
			settings: this.settings,
			unknown: this.unknown,
		};
	}
}

function parse(bytes: Uint8Array): unknown {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch (cause) {
		throw new InvalidRecordEntryError("encoding", cause);
	}
}

function isServerTime(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function without(fields: Fields, names: readonly string[]): Fields {
	return Object.fromEntries(
		Object.entries(fields).filter(([name]) => !names.includes(name)),
	);
}

function decodeSettings(
	value: Fields,
	kind: TopologyEntryKind,
): TopologyEntrySettings {
	const { strategy, maxAgeMs, deduplicationWindowMs, maxEntries, maxBytes } =
		value;
	const { delivery, leaseMs, maxAttempts, parkingAgeMs } = value;

	if (
		kind === "topic" &&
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

	if (
		kind === "subscription" &&
		(delivery === DeliveryMode.Competing ||
			delivery === DeliveryMode.Broadcast) &&
		isLeaseMs(leaseMs) &&
		isMaxAttempts(maxAttempts) &&
		isParkingAgeMs(parkingAgeMs)
	)
		return { delivery, leaseMs, maxAttempts, parkingAgeMs };

	throw new InvalidRecordEntryError("settings");
}

function topicSettings(declaration: TopicDeclaration): TopicSettings {
	const { retention, deduplicationWindowMs } = declaration;
	return withLimits(
		{
			strategy: retention.strategy,
			maxAgeMs: retention.maxAgeMs,
			deduplicationWindowMs,
		},
		retention,
	);
}

function withLimits(
	settings: TopicSettings,
	limits: { readonly maxEntries?: number; readonly maxBytes?: number },
): TopicSettings {
	return {
		...settings,
		...(limits.maxEntries === undefined
			? {}
			: { maxEntries: limits.maxEntries }),
		...(limits.maxBytes === undefined ? {} : { maxBytes: limits.maxBytes }),
	};
}

function isAbsentOrLimit(value: unknown): value is number | undefined {
	return value === undefined || isRetentionLimit(value);
}
