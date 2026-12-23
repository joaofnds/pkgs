import { describe, expect, it } from "bun:test";
import { RedisDeduplicationPool } from "./redis-deduplication-pool";

class StubLink {
	unwatched = 0;

	readonly name: string;
	readonly isOpen: boolean;
	readonly connection = {
		unwatch: async () => {
			this.unwatched += 1;
		},
	};

	constructor(state: { readonly name: string; readonly isOpen: boolean }) {
		this.name = state.name;
		this.isOpen = state.isOpen;
	}
}

describe(RedisDeduplicationPool, () => {
	it("lends an open link ahead of one that is reconnecting", async () => {
		const open = new StubLink({ name: "open", isOpen: true });
		const reconnecting = new StubLink({
			name: "reconnecting",
			isOpen: false,
		});
		const pool = new RedisDeduplicationPool([open, reconnecting]);

		const lent = await pool.run(async (link) => link.name);

		expect(lent).toBe("open");
	});

	it("lends a reconnecting link when no open one is idle", async () => {
		const pool = new RedisDeduplicationPool([
			new StubLink({ name: "reconnecting", isOpen: false }),
		]);

		const lent = await pool.run(async (link) => link.name);

		expect(lent).toBe("reconnecting");
	});

	it("clears the watch of a link whose section failed", async () => {
		const link = new StubLink({ name: "only", isOpen: true });
		const pool = new RedisDeduplicationPool([link]);

		await pool
			.run(async () => {
				throw new Error("refused");
			})
			.catch(() => {});

		expect(link.unwatched).toBe(1);
	});

	it("sends no watch clearing after a section that finished", async () => {
		const link = new StubLink({ name: "only", isOpen: true });
		const pool = new RedisDeduplicationPool([link]);

		await pool.run(async () => "stored");

		expect(link.unwatched).toBe(0);
	});
});
