import { InvalidRecordEntryError } from "./invalid-record-entry-error";
import { isRecord } from "./is-record";
import { isName } from "./name";
import { UnsupportedRecordVersionError } from "./unsupported-record-version-error";

export const TOPOLOGY_ENTRY_VERSION = 1;

export type TopologyEntryState = "active" | "retired";

export interface SettingDifference {
	readonly field: string;
	readonly declared: string | number;
	readonly actual: string | number;
}

export type EntrySettings = Readonly<
	Record<string, string | number | undefined>
>;

export type EntryFields = Readonly<Record<string, unknown>>;

export interface TopologyEntryProps<S extends EntrySettings> {
	readonly owner: string;
	readonly declaredAt: number;
	readonly state: TopologyEntryState;
	readonly settings: S;
	/** The fields a later release added, which a rewrite keeps. */
	readonly unknown: {
		readonly entry: EntryFields;
		readonly settings: EntryFields;
	};
}

const NO_LIMIT = "none";

const NOTHING_UNKNOWN = Object.freeze({ entry: {}, settings: {} });

/** What the topology record holds for one topic or subscription. */
export abstract class TopologyEntry<S extends EntrySettings = EntrySettings> {
	readonly owner: string;
	readonly declaredAt: number;
	readonly state: TopologyEntryState;
	readonly settings: S;
	private readonly unknown: TopologyEntryProps<S>["unknown"];

	protected constructor(props: TopologyEntryProps<S>) {
		if (!isServerTime(props.declaredAt))
			throw new RangeError(
				`declaredAt must be a server time in whole milliseconds, got ${props.declaredAt}`,
			);

		this.owner = props.owner;
		this.declaredAt = props.declaredAt;
		this.state = props.state;
		this.settings = props.settings;
		this.unknown = props.unknown;
		Object.freeze(this);
	}

	abstract retire(): TopologyEntry<S>;

	/** This entry with the declared settings, or `TopologyMismatchError` where one of them cannot change in place. */
	abstract reconciledTo(declared: TopologyEntry<S>): TopologyEntry<S>;

	differencesFrom(declared: TopologyEntry<S>): readonly SettingDifference[] {
		const recorded: EntrySettings = this.settings;
		const own: EntrySettings = declared.settings;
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

	protected props(): TopologyEntryProps<S> {
		return {
			owner: this.owner,
			declaredAt: this.declaredAt,
			state: this.state,
			settings: this.settings,
			unknown: this.unknown,
		};
	}
}

export function declaredProps<S extends EntrySettings>(declared: {
	readonly owner: string;
	readonly declaredAt: number;
	readonly settings: S;
}): TopologyEntryProps<S> {
	return { ...declared, state: "active", unknown: NOTHING_UNKNOWN };
}

export function decodedProps<S extends EntrySettings>(
	bytes: Uint8Array,
	decodeSettings: (settings: EntryFields) => S,
): TopologyEntryProps<S> {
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

	const known = decodeSettings(settings);

	return {
		owner,
		declaredAt,
		state,
		settings: known,
		unknown: { entry, settings: without(settings, Object.keys(known)) },
	};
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

function without(fields: EntryFields, names: readonly string[]): EntryFields {
	return Object.fromEntries(
		Object.entries(fields).filter(([name]) => !names.includes(name)),
	);
}
