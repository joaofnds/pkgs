/** An `INFO` reply, read as its `name:value` lines. */
export class InfoReply {
	private readonly fields: ReadonlyMap<string, string>;

	constructor(text: string) {
		const fields = new Map<string, string>();
		for (const line of text.split(/\r?\n/)) {
			const separator = line.indexOf(":");
			if (separator === -1) continue;

			const name = line.slice(0, separator);
			if (!fields.has(name)) fields.set(name, line.slice(separator + 1));
		}
		this.fields = fields;
	}

	field(name: string): string | undefined {
		return this.fields.get(name);
	}
}
