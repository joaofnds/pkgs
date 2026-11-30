import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { prepareFaults } from "./packed-faults";

describe("prepareFaults", () => {
	it("gives the consumer every build context its compose files name", async () => {
		await using consumer = await scratchConsumer();

		await prepareFaults(consumer.path);

		const contexts = await buildContexts(consumer.path);
		assert.notDeepEqual(contexts, []);
		assert.deepEqual(
			contexts.filter((context) => !existsSync(join(context, "Dockerfile"))),
			[],
		);
	});
});

async function scratchConsumer() {
	const path = await mkdtemp(join(tmpdir(), "flume-packed-consumer-"));
	await mkdir(join(path, "node_modules/@joaofnds"), { recursive: true });

	return {
		path,
		[Symbol.asyncDispose]: () => rm(path, { recursive: true, force: true }),
	};
}

async function buildContexts(consumer: string): Promise<string[]> {
	const files = (await readdir(consumer, { recursive: true }))
		.filter((name) => !name.startsWith("node_modules"))
		.filter((name) => name.endsWith(".yaml"))
		.map((name) => join(consumer, name));
	const contexts = await Promise.all(
		files.map(async (file) =>
			[...(await readFile(file, "utf8")).matchAll(/^\s*build:(.*)$/gm)].map(
				([, context]) => join(dirname(file), context.trim()),
			),
		),
	);

	return contexts.flat();
}
