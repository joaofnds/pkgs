/** The records a handler writes, kept apart from it so a run checks what was written rather than what the handler says it did. */
export interface EffectJournal {
	/** Writes the effect for `key` unless one is already written, as an idempotent handler does. */
	commit(key: string): void;
	/** The id of each record written for `key`. */
	records(key: string): readonly string[];
}

/** One record per key, each with an id of its own. */
export class MemoryEffectJournal implements EffectJournal {
	private readonly written = new Map<string, string[]>();
	private writes = 0;

	commit(key: string): void {
		if (this.written.has(key)) return;
		this.writes += 1;
		this.written.set(key, [`effect-${this.writes}`]);
	}

	records(key: string): readonly string[] {
		return this.written.get(key) ?? [];
	}
}
