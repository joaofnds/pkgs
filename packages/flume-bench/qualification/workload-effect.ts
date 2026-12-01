import { DatabaseSync, type StatementSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const SQLITE_BUSY = 5;
const openingBusyTimeoutMs = 5000;

export function createServiceDatabase(path: string) {
	using db = new DatabaseSync(path);
	db.exec(
		"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE completed(id INTEGER PRIMARY KEY) STRICT",
	);
}

export class EffectReceipts {
	private readonly db: DatabaseSync;
	private readonly insert: StatementSync;

	constructor(path: string) {
		this.db = new DatabaseSync(path, { timeout: openingBusyTimeoutMs });
		this.db.exec("PRAGMA synchronous=FULL");
		this.insert = this.db.prepare(
			"INSERT INTO completed(id) VALUES (?) ON CONFLICT(id) DO NOTHING",
		);

		this.db.exec("PRAGMA busy_timeout=0");
	}

	async commit(id: number, deadline: AbortSignal): Promise<boolean> {
		for (;;) {
			try {
				return this.insert.run(id).changes > 0;
			} catch (error) {
				if (!busy(error)) throw error;
			}

			deadline.throwIfAborted();
			await delay(1);
		}
	}

	[Symbol.dispose]() {
		this.db.close();
	}
}

function busy(error: unknown) {
	return (
		error instanceof Error &&
		"errcode" in error &&
		typeof error.errcode === "number" &&
		(error.errcode & 0xff) === SQLITE_BUSY
	);
}
