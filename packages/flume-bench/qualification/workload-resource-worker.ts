import assert from "node:assert/strict";
import { parentPort } from "node:worker_threads";
import { type ResourceRequest, resources } from "./workload-environment";

const port = parentPort;
assert.ok(port, "the resource sampler runs as a worker thread");
port.on("message", async (request: ResourceRequest) => {
	try {
		port.postMessage({
			measured: await resources(
				request.pids,
				request.backend,
				request.replicated,
			),
		});
	} catch (failure) {
		port.postMessage({ failure });
	}
});
