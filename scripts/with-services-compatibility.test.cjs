const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { describe, test } = require("node:test");
const { besideRedis } = require("./test/service-run.cjs");

const LIST_TIMEOUT_MS = 5_000;

describe("with-services", { concurrency: true }, () => {
	test("ends with the status of the command it ran", async () => {
		const exited = await besideRedis("exit 3");

		assert.equal(exited.status, 3);
	});

	for (const { left, command, listing } of [
		{
			left: "a container",
			command:
				'docker create --label "$WORKSPACE_TEST_LABEL" "$(docker compose config --images)"',
			listing: ["ps", "--all"],
		},
		{
			left: "a network",
			command:
				'docker network create --label "$WORKSPACE_TEST_LABEL" "left-by-$WORKSPACE_TEST_LABEL"',
			listing: ["network", "ls"],
		},
	]) {
		test(`fails a run that left ${left} in Docker, and removes it`, async () => {
			const { status, stdout } = await besideRedis(command);
			const [id] = /^[0-9a-f]{64}$/m.exec(stdout);
			const present = execFileSync("docker", [...listing, "--no-trunc"], {
				timeout: LIST_TIMEOUT_MS,
			});

			assert.equal(status, 1);
			assert.ok(!String(present).includes(id));
		});
	}
});
