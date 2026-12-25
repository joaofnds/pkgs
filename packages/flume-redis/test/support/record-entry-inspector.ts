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
		const entry = await this.at(key);
		await this.client.set(key, JSON.stringify({ ...entry, state: "retired" }));
	}

	async rewriteUnchanged(key: string): Promise<void> {
		const moved = `${key}:moved`;

		await this.client.rename(key, moved);
		await this.client.rename(moved, key);
	}
}
