import { RedisClient } from "./redis-client";
import { StoredEntry, storedEntry } from "./stored-entry";

export class RecordEntryInspector {
	constructor(private readonly client: RedisClient) {}

	async at(key: string): Promise<StoredEntry> {
		const stored = await this.client.get(key);
		if (stored === null) throw new Error(`no record entry at ${key}`);

		return storedEntry(stored);
	}

	async retire(key: string): Promise<void> {
		await this.client.set(
			key,
			JSON.stringify({ ...(await this.at(key)), state: "retired" }),
		);
	}

	/** Writes the entry again as it is, which aborts a transaction that watches it. */
	async rewrite(key: string): Promise<void> {
		const moved = `${key}:moved`;

		await this.client.rename(key, moved);
		await this.client.rename(moved, key);
	}
}
