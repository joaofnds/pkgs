export type JsonEntry = readonly [key: string, value: unknown];

export class JsonRecord {
	readonly #entries: readonly JsonEntry[];

	constructor(entries: readonly JsonEntry[]) {
		this.#entries = entries;
	}

	static entriesOf(value: object): readonly JsonEntry[] | undefined {
		return #entries in value ? value.#entries : undefined;
	}
}
