export interface EffectJournal {
	commit(key: string): void;
	records(key: string): readonly string[];
}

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
