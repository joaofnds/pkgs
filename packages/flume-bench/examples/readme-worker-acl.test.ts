import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { redisDataCommands } from "../benchmark/bench-redis-user";

describe("packages/flume-redis/README.md", () => {
	it("grants the worker the commands the qualification suites grant", async () => {
		const markdown = await readFile(
			join(__dirname, "../../flume-redis/README.md"),
			"utf8",
		);
		const block = markdown
			.split("```")
			.find((part) => part.includes("addresses.aclPattern"));
		assert.ok(block, "no code block grants addresses.aclPattern");

		const granted = [...block.matchAll(/"(\+[a-z|]+)"/g)].map(
			([, command]) => command,
		);

		assert.deepEqual(granted.sort(), [...redisDataCommands].sort());
	});
});
