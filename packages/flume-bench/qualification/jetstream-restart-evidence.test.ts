import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { restartEvidence } from "./jetstream-restart-evidence";

const routeRefused =
	"nats-c-1  | [1] 2026/12/02 10:51:27.937657 [ERR] Error trying to connect to route (attempt 1): dial tcp 192.168.107.3:6222: connect: connection refused";

function verdict(reason: string) {
	return `nats-c-1  | [1] 2026/12/02 10:51:37.454276 [WRN] Healthcheck failed: "${reason}"`;
}

describe("restartEvidence", () => {
	test("keeps a node's warnings and errors and leaves out its info lines", () => {
		const snapshot =
			"nats-c-1  | [1] 2026/12/02 10:51:29.661046 [WRN] Failed to install snapshot for '$G > jobs > worker' [C-R3F-RFeZjJrA]: store is closed";
		const log = [
			"nats-c-1  | [1] 2026/12/02 10:51:27.900000 [INF] Starting nats-server",
			routeRefused,
			snapshot,
		].join("\n");

		const evidence = restartEvidence(log);

		assert.deepEqual(evidence, [routeRefused, snapshot]);
	});

	test("names only the latest healthcheck verdict however many probes failed before it", () => {
		const latest = verdict(
			"JetStream stream '$G > jobs' is not current: group node unhealthy",
		);
		const log = [
			routeRefused,
			...Array.from({ length: 40 }, () =>
				verdict("JetStream is still recovering meta layer"),
			),
			latest,
		].join("\n");

		const evidence = restartEvidence(log);

		assert.deepEqual(evidence, [routeRefused, latest]);
	});

	test("keeps only the latest ten other lines", () => {
		const lines = Array.from(
			{ length: 12 },
			(_, attempt) =>
				`nats-c-1  | [1] 2026/12/02 10:51:27.937657 [ERR] Error trying to connect to route (attempt ${attempt}): connection refused`,
		);

		const evidence = restartEvidence(lines.join("\n"));

		assert.deepEqual(evidence, lines.slice(2));
	});
});
