import { describe, expect, it } from "bun:test";
import { createClient } from "redis";
import type { WriteClient } from "../src/clients";
import { RedisCommandRefused } from "../src/redis-command-refused";
import { watchedTransaction } from "../src/redis-parking-native";
import { testCommandLane } from "./support/command-lane";
import { REDIS_URL } from "./support/harness";

const TIMEOUT_MS = 3000;

async function openLane() {
	const lane = testCommandLane({ url: REDIS_URL }, 4, TIMEOUT_MS);
	await lane.open(new AbortController().signal);
	return lane;
}

function uniqueKeys() {
	const prefix = `flume:test:watched:${crypto.randomUUID()}`;
	return [`${prefix}:first`, `${prefix}:second`] as const;
}

describe("watchedTransaction", () => {
	it("lets the next queued sequence read while the previous EXEC awaits its reply", async () => {
		const lane = await openLane();
		const [first, second] = uniqueKeys();
		const events: string[] = [];
		try {
			const earlier = watchedTransaction(
				lane,
				performance.now() + TIMEOUT_MS,
				[first],
				() => Promise.resolve(),
				async (_client, _state, commit) => {
					const replied = commit([["SET", first, "earlier"]]);
					events.push("earlier sent");
					await replied;
					events.push("earlier replied");
				},
			);
			const later = watchedTransaction(
				lane,
				performance.now() + TIMEOUT_MS,
				[second],
				async () => {
					events.push("later read");
				},
				async (_client, _state, commit) => {
					await commit([["SET", second, "later"]]);
				},
			);

			await Promise.all([earlier, later]);

			expect(events).toEqual(["earlier sent", "later read", "earlier replied"]);
		} finally {
			await lane.run((writer) => writer.del([first, second]));
			await lane.close();
		}
	});

	it("keeps the next sequence's WATCH in force when the previous EXEC aborts", async () => {
		const lane = await openLane();
		const maint = createClient({ url: REDIS_URL, RESP: 2 });
		await maint.connect();
		const [first, second] = uniqueKeys();
		const attempts: Record<string, number> = {};
		const contended = (key: string) =>
			watchedTransaction(
				lane,
				performance.now() + TIMEOUT_MS,
				[key],
				async (client) => {
					await client.get(key);
					attempts[key] = (attempts[key] ?? 0) + 1;
					if (attempts[key] === 1) await maint.set(key, "elsewhere");
				},
				async (_client, _state, commit) => {
					await commit([["SET", key, "mine"]]);
				},
			);
		try {
			await Promise.all([contended(first), contended(second)]);

			expect(attempts).toEqual({ [first]: 2, [second]: 2 });
		} finally {
			await maint.del([first, second]);
			await maint.close();
			await lane.close();
		}
	});

	it("queues a retry behind the sequence that took the writer", async () => {
		const lane = await openLane();
		const maint = createClient({ url: REDIS_URL, RESP: 2 });
		await maint.connect();
		const [first, second] = uniqueKeys();
		const events: string[] = [];
		let attempts = 0;
		const sequence = (
			name: string,
			key: string,
			read: (client: WriteClient) => Promise<void>,
		) =>
			watchedTransaction(
				lane,
				performance.now() + TIMEOUT_MS,
				[key],
				async (client) => {
					events.push(`${name} read`);
					await read(client);
				},
				async (_client, _state, commit) => {
					const replied = commit([["SET", key, name]]);
					events.push(`${name} sent`);
					await replied;
				},
			);
		try {
			const earlier = sequence("earlier", first, async (client) => {
				await client.get(first);
				attempts++;
				if (attempts === 1) await maint.set(first, "elsewhere");
			});
			const later = sequence("later", second, async (client) => {
				await client.get(second);
				await maint.ping();
			});

			await Promise.all([earlier, later]);

			expect(events).toEqual([
				"earlier read",
				"earlier sent",
				"later read",
				"later sent",
				"earlier read",
				"earlier sent",
			]);
		} finally {
			await maint.del([first, second]);
			await maint.close();
			await lane.close();
		}
	});

	it("passes the writer on when a sequence ends without sending EXEC", async () => {
		const lane = await openLane();
		const [first, second] = uniqueKeys();
		try {
			const earlier = watchedTransaction(
				lane,
				performance.now() + TIMEOUT_MS,
				[first],
				() => Promise.resolve(),
				() => Promise.resolve(),
			);
			const later = watchedTransaction(
				lane,
				performance.now() + TIMEOUT_MS,
				[second],
				() => Promise.resolve(),
				async (_client, _state, commit) => {
					await commit([["SET", second, "later"]]);
				},
			);

			await Promise.all([earlier, later]);

			expect(await lane.run((writer) => writer.get(second))).toBe("later");
		} finally {
			await lane.run((writer) => writer.del([first, second]));
			await lane.close();
		}
	});

	it("refuses a second EXEC from one sequence", async () => {
		const lane = await openLane();
		const [first] = uniqueKeys();
		try {
			const outcome = watchedTransaction(
				lane,
				performance.now() + TIMEOUT_MS,
				[first],
				() => Promise.resolve(),
				async (_client, _state, commit) => {
					await commit([["SET", first, "once"]]);
					await commit([["SET", first, "twice"]]);
				},
			);

			await expect(outcome).rejects.toBeInstanceOf(RedisCommandRefused);
			expect(await lane.run((writer) => writer.get(first))).toBe("once");
		} finally {
			await lane.run((writer) => writer.del(first));
			await lane.close();
		}
	});
});
