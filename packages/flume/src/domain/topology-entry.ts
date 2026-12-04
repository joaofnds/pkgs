import { DeliveryMode } from "./delivery-mode";
import { InvalidRecordEntryError } from "./invalid-record-entry-error";
import { isName } from "./name";
import { isRetentionAge, RetentionStrategy } from "./retention";
import { isMaxAttempts } from "./retry-policy";
import { isLeaseMs, Subscription } from "./subscription";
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

export type TopologyEntrySettings =
	| { readonly strategy: RetentionStrategy; readonly maxAgeMs: number }
	| {
			readonly delivery: DeliveryMode;
			readonly leaseMs: number;
			readonly maxAttempts: number;
	  };

export class TopologyEntry {
	private constructor(
		readonly owner: string,
		readonly declaredAt: number,
		readonly state: TopologyEntryState,
		readonly settings: TopologyEntrySettings,
	) {
		if (!isServerTime(declaredAt))
			throw new RangeError(
				`declaredAt must be a server time in whole milliseconds, got ${declaredAt}`,
			);
		Object.freeze(this);
	}

	static forTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): TopologyEntry {
		return new TopologyEntry(declaration.owner, declaredAt, "active", {
			strategy: declaration.retention.strategy,
			maxAgeMs: declaration.retention.maxAgeMs,
		});
	}

	static forSubscription(
		subscription: Subscription,
		declaredAt: number,
	): TopologyEntry {
		return new TopologyEntry(subscription.namespace, declaredAt, "active", {
			delivery: subscription.delivery,
			leaseMs: subscription.leaseMs,
			maxAttempts: subscription.retry.maxAttempts,
		});
	}

	static decode(bytes: Uint8Array, kind: TopologyEntryKind): TopologyEntry {
		const value = parse(bytes);
		if (!isRecord(value)) throw new InvalidRecordEntryError("entry");

		const { version, owner, declaredAt, state, settings } = value;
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

		return new TopologyEntry(
			owner,
			declaredAt,
			state,
			decodeSettings(settings, kind),
		);
	}

	canStartFromRetained(): boolean {
		return "strategy" in this.settings && this.settings.strategy === "window";
	}

	retire(): TopologyEntry {
		return new TopologyEntry(
			this.owner,
			this.declaredAt,
			"retired",
			this.settings,
		);
	}

	reconciledTo(declared: TopologyEntry): TopologyEntry {
		if (
			"strategy" in this.settings &&
			"strategy" in declared.settings &&
			this.settings.strategy !== declared.settings.strategy
		)
			throw new TopologyMismatchError({
				field: "strategy",
				requirement: `the recorded ${this.settings.strategy}, since a topic that needs another strategy is a new topic`,
			});
		if (
			"delivery" in this.settings &&
			"delivery" in declared.settings &&
			this.settings.delivery !== declared.settings.delivery
		)
			throw new TopologyMismatchError({
				field: "delivery",
				requirement: `the recorded ${this.settings.delivery}, since competing and broadcast positions are different broker resources`,
			});

		return new TopologyEntry(
			this.owner,
			this.declaredAt,
			this.state,
			declared.settings,
		);
	}

	differencesFrom(declared: TopologyEntry): readonly SettingDifference[] {
		const recorded: Readonly<Record<string, string | number>> = this.settings;

		return Object.entries(declared.settings)
			.filter(([field, value]) => recorded[field] !== value)
			.map(([field, value]) => ({
				field,
				declared: value,
				actual: recorded[field],
			}));
	}

	encode(): Uint8Array {
		return new TextEncoder().encode(
			JSON.stringify({
				version: TOPOLOGY_ENTRY_VERSION,
				owner: this.owner,
				declaredAt: this.declaredAt,
				state: this.state,
				settings: this.settings,
			}),
		);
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

function decodeSettings(
	value: unknown,
	kind: TopologyEntryKind,
): TopologyEntrySettings {
	if (!isRecord(value)) throw new InvalidRecordEntryError("settings");

	const { strategy, maxAgeMs, delivery, leaseMs, maxAttempts } = value;
	if (
		kind === "topic" &&
		(strategy === "untilAcknowledged" || strategy === "window") &&
		isRetentionAge(maxAgeMs)
	)
		return { strategy, maxAgeMs };
	if (
		kind === "subscription" &&
		(delivery === DeliveryMode.Competing ||
			delivery === DeliveryMode.Broadcast) &&
		isLeaseMs(leaseMs) &&
		isMaxAttempts(maxAttempts)
	)
		return { delivery, leaseMs, maxAttempts };

	throw new InvalidRecordEntryError("settings");
}
