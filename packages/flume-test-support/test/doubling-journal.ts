import { EffectJournal } from "../src/effect-journal";

export class DoublingJournal implements EffectJournal {
	private readonly written = new Map<string, string[]>();

	commit(key: string): void {
		this.written.set(key, [`${key}-first`, `${key}-second`]);
	}

	records(key: string): readonly string[] {
		const records = this.written.get(key);
		if (records === undefined) return [];

		return records;
	}
}
