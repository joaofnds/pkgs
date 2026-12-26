import { describe, expect, it } from "bun:test";

import { MissingTestServerError } from "../src/missing-test-server-error";
import { workerServerUrl } from "../src/worker-server-url";

describe(workerServerUrl, () => {
	const servers = "redis://127.0.0.1:5001 redis://127.0.0.1:5002";

	it("names the server started for the parallel worker running the tests", () => {
		expect(
			workerServerUrl("redis", {
				WORKSPACE_TEST_BROKER_URLS: servers,
				BUN_TEST_WORKER_ID: "2",
			}),
		).toBe("redis://127.0.0.1:5002");
	});

	describe.each([
		{
			situation: "fewer servers started than workers",
			env: { WORKSPACE_TEST_BROKER_URLS: servers, BUN_TEST_WORKER_ID: "3" },
			worker: 3,
		},
		{
			situation: "the suite runs without its servers",
			env: {},
			worker: 1,
		},
		{
			situation: "the servers started speak another protocol",
			env: { WORKSPACE_TEST_BROKER_URLS: "nats://127.0.0.1:4222" },
			worker: 1,
		},
	])("when $situation", ({ env, worker }) => {
		it("refuses to name one", () => {
			expect(() => workerServerUrl("redis", env)).toThrow(
				expect.objectContaining({
					constructor: MissingTestServerError,
					scheme: "redis",
					worker,
				}),
			);
		});
	});

	describe("when one process runs every file", () => {
		it("names the first server", () => {
			expect(
				workerServerUrl("redis", { WORKSPACE_TEST_BROKER_URLS: servers }),
			).toBe("redis://127.0.0.1:5001");
		});
	});
});
