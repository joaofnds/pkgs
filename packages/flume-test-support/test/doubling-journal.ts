import { EffectJournal } from "../src/effect-journal";

export class DoublingJournal implements EffectJournal {
	private readonly written = new Map<string, string[]>();

	commit(key: string): void {
		this.written.set(key, [`${key}-first`, `${key}-second`]);
	}

	records(key: string): readonly string[] {
		return this.written.get(key) ?? [];
	}
}
