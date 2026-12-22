import { EffectJournal } from "../src/effect-journal";

/** Writes two records for every commit, as a handler whose effect is not idempotent would. */
export class DoublingJournal implements EffectJournal {
	private readonly written = new Map<string, string[]>();

	commit(key: string): void {
		this.written.set(key, [`${key}-first`, `${key}-second`]);
	}

	records(key: string): readonly string[] {
		return this.written.get(key) ?? [];
	}
}
