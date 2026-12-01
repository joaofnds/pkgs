import { DatabaseSync, type StatementSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const SQLITE_BUSY = 5;

export class EffectReceipts {
	private readonly db: DatabaseSync;
	private readonly insert: StatementSync;

	constructor(path: string) {
		this.db = new DatabaseSync(path, { timeout: 50 });
		this.db.exec("PRAGMA synchronous=FULL");
		this.insert = this.db.prepare(
			"INSERT INTO completed(id) VALUES (?) ON CONFLICT(id) DO NOTHING",
		);
	}

	async commit(id: number, signal: AbortSignal): Promise<boolean> {
		for (;;) {
			try {
				return this.insert.run(id).changes > 0;
			} catch (error) {
				if (!locked(error)) throw error;
			}

			signal.throwIfAborted();
			await delay(1);
		}
	}

	[Symbol.dispose]() {
		this.db.close();
	}
}

function locked(error: unknown) {
	return (
		error instanceof Error &&
		"errcode" in error &&
		error.errcode === SQLITE_BUSY
	);
}
