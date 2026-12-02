import assert from "node:assert/strict";
import { inspect } from "node:util";
import { parentPort } from "node:worker_threads";
import { resources } from "./workload-environment";
import type {
	ResourceReply,
	ResourceRequest,
} from "./workload-resource-sampler";

const port = parentPort;
assert.ok(port, "the resource sampler runs as a worker thread");
port.on("message", async (request: ResourceRequest) => {
	let reply: ResourceReply;
	try {
		reply = {
			measured: await resources(
				request.pids,
				request.backend,
				request.replicated,
			),
		};
	} catch (failure) {
		// Posting an error keeps only its message, which drops an exec failure's code and signal.
		reply = { failure: inspect(failure) };
	}
	port.postMessage(reply);
});
