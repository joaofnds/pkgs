const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { describe, test } = require("node:test");
const { besideRedis } = require("./test/service-run.cjs");

describe("with-services", { concurrency: true }, () => {
	test("ends with the status of the command it ran", async () => {
		const { status } = await besideRedis("exit 3");

		assert.equal(status, 3);
	});

	test("fails a run that left something in Docker, and removes it", async () => {
		const { status, stdout } = await besideRedis(
			'docker network create --label "$WORKSPACE_TEST_LABEL" "left-by-$WORKSPACE_TEST_LABEL"',
		);
		const [network] = /^[0-9a-f]{64}$/m.exec(stdout);
		const networks = execFileSync("docker", ["network", "ls", "--no-trunc"]);

		assert.equal(status, 1);
		assert.ok(!String(networks).includes(network));
	});
});
