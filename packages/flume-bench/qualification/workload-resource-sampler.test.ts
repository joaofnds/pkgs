import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
	ResourceSampleError,
	ResourceSampler,
} from "./workload-resource-sampler";

const target = { backend: "nats", replicated: true } as const;
const measured = {
	harnessAndWorkerTcp: 3,
	nodes: { "nats-a": { diskBytes: 4096, rssBytes: 8192 } },
};
const port = `require("node:worker_threads").parentPort`;
const stubs = {
	replying: `${port}.on("message", () => ${port}.postMessage({ measured: ${JSON.stringify(measured)} }));`,
	failingToLoad: `throw new Error("resource worker failed to load");`,
	exitingOnRequest: `${port}.on("message", () => process.exit(3));`,
	silent: `${port}.on("message", () => {});`,
};
let directory: string;

function stub(name: keyof typeof stubs) {
	return join(directory, `${name}.cjs`);
}

describe("ResourceSampler", () => {
	before(async () => {
		directory = await mkdtemp(join(tmpdir(), "flume-resource-sampler-"));
		for (const [name, source] of Object.entries(stubs)) {
			await writeFile(join(directory, `${name}.cjs`), source);
		}
	});

	after(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	test("returns what its worker measured", async () => {
		await using sampler = new ResourceSampler(stub("replying"), target, 5000);

		const result = await sampler.measure([]);

		assert.deepEqual(result, measured);
	});

	describe("when its worker fails to load", () => {
		test("rejects the sample with the worker's error", async () => {
			await using sampler = new ResourceSampler(
				stub("failingToLoad"),
				target,
				5000,
			);

			await assert.rejects(sampler.measure([]), /failed to load/);
		});
	});

	describe("when its worker exits without an error", () => {
		test("rejects the sample before the deadline", async () => {
			await using sampler = new ResourceSampler(
				stub("exitingOnRequest"),
				target,
				60000,
			);

			await assert.rejects(sampler.measure([]), ResourceSampleError);
		});
	});

	describe("when its worker never answers", () => {
		test("rejects the sample at the deadline", async () => {
			await using sampler = new ResourceSampler(stub("silent"), target, 50);

			await assert.rejects(sampler.measure([]), ResourceSampleError);
		});
	});

	describe("when the measurement fails in the worker", () => {
		test("rejects with the failure's process details", async () => {
			await using sampler = new ResourceSampler(
				join(__dirname, "workload-resource-worker.ts"),
				target,
				30000,
			);

			const failure = await sampler.measure([]).then(
				() => assert.fail("the sample succeeded without a broker"),
				(error: unknown) => error,
			);

			assert.ok(failure instanceof ResourceSampleError);
			assert.match(failure.message, /code: /);
		});
	});
});
