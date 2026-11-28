const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { createRequire } = require("node:module");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const consumer = createRequire(
	join(__dirname, "../packages/flume/package.json"),
);
const { DeploymentJournal } = consumer("@joaofnds/flume/operator");
const command = {
	kind: "enroll",
	target: "orders",
	contract: "blue",
	expectedRevision: 0,
};

if (process.argv[2] === "hold") {
	const journal = DeploymentJournal.open(process.argv[3], "orders");
	journal
		.execute(command, {
			capture: async () => "100-0",
			apply: async (_intent, _id, checkpoint) => {
				checkpoint.save("all prior processes closed");
				// The live IPC listener holds the process until its parent kills it.
				process.on("message", () => {});
				process.send("submitted");
				return new Promise(() => {});
			},
			reconcile: () => assert.fail("first submission was already recorded"),
		})
		.catch((error) => {
			console.error(error);
			process.exit(1);
		});
} else {
	const { test } = require("node:test");
	test(
		"a killed operator leaves the exact pending request for its successor",
		{ timeout: 5000 },
		async () => {
			const scratch = mkdtempSync(join(tmpdir(), "flume-operator-"));
			const directory = join(scratch, "deployment");
			const journal = DeploymentJournal.create(directory, "orders");
			const child = fork(__filename, ["hold", directory], {
				execArgv: [],
				stdio: ["ignore", "ignore", "inherit", "ipc"],
			});
			const exited = once(child, "exit");
			try {
				const [message] = await Promise.race([
					once(child, "message", { signal: AbortSignal.timeout(2000) }),
					exited,
				]);
				assert.equal(message, "submitted");
				const conflict = {
					capture: () => assert.fail("contender captured"),
					apply: () => assert.fail("contender submitted"),
					reconcile: () => assert.fail("contender interrupted active owner"),
				};
				await assert.rejects(
					journal.execute(command, conflict),
					/another topology operator is active/,
				);
				child.kill("SIGKILL");
				await exited;
				const successor = DeploymentJournal.open(directory, "orders");
				assert.equal(successor.status().pending.intent, "100-0");
				assert.equal(
					successor.status().pending.checkpoint,
					"all prior processes closed",
				);
				await assert.rejects(successor.assertIdle(), /operation is pending/);
				await assert.rejects(
					successor.execute({ ...command, kind: "retire" }, conflict),
					/operation is pending/,
				);
				const result = await successor.execute(command, {
					...conflict,
					reconcile: async (intent) => intent,
				});
				assert.equal(result, "100-0");
				assert.equal(await successor.execute(command, conflict), result);
				assert.equal(successor.status().revision, 1);
			} finally {
				if (child.exitCode === null && child.signalCode === null)
					child.kill("SIGKILL");
				await exited;
				rmSync(scratch, { recursive: true, force: true });
			}
		},
	);
}
