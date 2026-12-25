import { InvalidRecordEntryError } from "./invalid-record-entry-error";
import { isRecord } from "./is-record";
import { isName } from "./name";
import { UnsupportedRecordVersionError } from "./unsupported-record-version-error";

const TOPOLOGY_ENTRY_VERSION = 1;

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

export interface OwnedSettings<S extends EntrySettings> {
	readonly owner: string;
	readonly settings: S;
}

export interface TopologyEntryProps<
	S extends EntrySettings,
> extends OwnedSettings<S> {
	readonly declaredAt: number;
	readonly state: TopologyEntryState;
	readonly laterFields: {
		readonly entry: EntryFields;
		readonly settings: EntryFields;
	};
}

const NO_LIMIT = "none";

const NO_LATER_FIELDS = Object.freeze({ entry: {}, settings: {} });

export abstract class TopologyEntry<S extends EntrySettings = EntrySettings> {
	readonly owner: string;
	readonly declaredAt: number;
	readonly state: TopologyEntryState;
	readonly settings: S;
	private readonly laterFields: TopologyEntryProps<S>["laterFields"];

	protected constructor(props: TopologyEntryProps<S>) {
		if (!isServerTime(props.declaredAt)) {
			throw new RangeError(
				`declaredAt must be a server time in whole milliseconds, got ${props.declaredAt}`,
			);
		}

		this.owner = props.owner;
		this.declaredAt = props.declaredAt;
		this.state = props.state;
		this.settings = props.settings;
		this.laterFields = props.laterFields;
	}

	abstract retire(): TopologyEntry<S>;

	differencesFrom({
		owner,
		settings,
	}: OwnedSettings<S>): readonly SettingDifference[] {
		const recorded: EntrySettings = { owner: this.owner, ...this.settings };
		const own: EntrySettings = { owner, ...settings };
		const fields = new Set([...Object.keys(own), ...Object.keys(recorded)]);

		return Array.from(fields)
			.filter((field) => recorded[field] !== own[field])
			.map((field) => ({
				field,
				declared: settingOf(own, field),
				actual: settingOf(recorded, field),
			}));
	}

	encode(): Uint8Array {
		return new TextEncoder().encode(
			JSON.stringify({
				...this.laterFields.entry,
				version: TOPOLOGY_ENTRY_VERSION,
				owner: this.owner,
				declaredAt: this.declaredAt,
				state: this.state,
				settings: { ...this.laterFields.settings, ...this.settings },
			}),
		);
	}

	protected props(): TopologyEntryProps<S> {
		return {
			owner: this.owner,
			declaredAt: this.declaredAt,
			state: this.state,
			settings: this.settings,
			laterFields: this.laterFields,
		};
	}
}

function settingOf(settings: EntrySettings, field: string): string | number {
	const setting = settings[field];
	if (setting === undefined) return NO_LIMIT;

	return setting;
}

export function declaredProps<S extends EntrySettings>(declared: {
	readonly owner: string;
	readonly declaredAt: number;
	readonly settings: S;
}): TopologyEntryProps<S> {
	return { ...declared, state: "active", laterFields: NO_LATER_FIELDS };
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
	) {
		throw new InvalidRecordEntryError("version");
	}

	if (version !== TOPOLOGY_ENTRY_VERSION) {
		throw new UnsupportedRecordVersionError(version);
	}

	if (!isName(owner, "namespace")) throw new InvalidRecordEntryError("owner");

	if (!isServerTime(declaredAt)) {
		throw new InvalidRecordEntryError("declaredAt");
	}

	if (state !== "active" && state !== "retired") {
		throw new InvalidRecordEntryError("state");
	}

	if (!isRecord(settings)) throw new InvalidRecordEntryError("settings");

	const known = decodeSettings(settings);

	return {
		owner,
		declaredAt,
		state,
		settings: known,
		laterFields: { entry, settings: without(settings, Object.keys(known)) },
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
