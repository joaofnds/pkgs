import { describe, expect, it } from "bun:test";
import { RedisDeduplicationPool } from "./redis-deduplication-pool";

class StubConnection {
	unwatched = 0;

	readonly name: string;
	isReady: boolean;

	constructor(state: { readonly name: string; readonly isReady: boolean }) {
		this.name = state.name;
		this.isReady = state.isReady;
	}

	async unwatch(): Promise<void> {
		this.unwatched += 1;
	}
}

describe(RedisDeduplicationPool, () => {
	it("lends a ready connection ahead of one that is reconnecting", async () => {
		const ready = new StubConnection({ name: "ready", isReady: true });
		const reconnecting = new StubConnection({
			name: "reconnecting",
			isReady: false,
		});
		const pool = new RedisDeduplicationPool([ready, reconnecting]);

		const lent = await pool.run(async (connection) => connection.name);

		expect(lent).toBe("ready");
	});

	it("lends a reconnecting connection when no ready one is idle", async () => {
		const pool = new RedisDeduplicationPool([
			new StubConnection({ name: "reconnecting", isReady: false }),
		]);

		const lent = await pool.run(async (connection) => connection.name);

		expect(lent).toBe("reconnecting");
	});

	it("clears the watch of a connection whose section failed", async () => {
		const connection = new StubConnection({ name: "only", isReady: true });
		const pool = new RedisDeduplicationPool([connection]);

		await pool
			.run(async () => {
				throw new Error("refused");
			})
			.catch(() => {});

		expect(connection.unwatched).toBe(1);
	});

	it("sends no watch clearing after a section that finished", async () => {
		const connection = new StubConnection({ name: "only", isReady: true });
		const pool = new RedisDeduplicationPool([connection]);

		await pool.run(async () => "stored");

		expect(connection.unwatched).toBe(0);
	});
});
