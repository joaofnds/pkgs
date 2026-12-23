import { describe, expect, it } from "bun:test";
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

	it("names the first server when one process runs every file", () => {
		expect(
			workerServerUrl("redis", { WORKSPACE_TEST_BROKER_URLS: servers }),
		).toBe("redis://127.0.0.1:5001");
	});

	it.each([
		{
			situation: "fewer servers started than workers",
			env: { WORKSPACE_TEST_BROKER_URLS: servers, BUN_TEST_WORKER_ID: "3" },
			message: "no redis server was started for test worker 3",
		},
		{
			situation: "the suite runs without its servers",
			env: {},
			message: "no redis server was started for test worker 1",
		},
		{
			situation: "the servers started speak another protocol",
			env: { WORKSPACE_TEST_BROKER_URLS: "nats://127.0.0.1:4222" },
			message: "no redis server was started for test worker 1",
		},
	])("refuses to name one when $situation", ({ env, message }) => {
		expect(() => workerServerUrl("redis", env)).toThrow(message);
	});
});
