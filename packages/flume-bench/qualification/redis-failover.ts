import assert from "node:assert/strict";
import { eventually, LocalBrokerLab } from "./local-broker-lab";
export async function redisFailover(lab: LocalBrokerLab) {
	const redis = (node: string, ...command: string[]) =>
		lab.compose("exec", "-T", node, "redis-cli", "-e", "--raw", ...command);
	const stream = "jobs";
	const settings = await Promise.all(
		["primary", "replica"].map(async (node) => {
			const values = await redis(
				node,
				"CONFIG",
				"GET",
				"appendonly",
				"appendfsync",
				"maxmemory-policy",
			);
			const parts = values.split("\n");
			const config: Record<string, string> = {};

			for (let i = 0; i < parts.length; i += 2) config[parts[i]] = parts[i + 1];
			assert.deepEqual(config, {
				appendonly: "yes",
				appendfsync: "always",
				"maxmemory-policy": "noeviction",
			});

			return { node, config };
		}),
	);

	await eventually(async () => {
		assert.match(
			await redis("replica", "INFO", "replication"),
			/master_link_status:up\b/,
		);
	});
	const replicated = await redis(
		"primary",
		"XADD",
		stream,
		"*",
		"event",
		"before-partition",
	);

	await eventually(async () => {
		assert.equal(
			await redis("replica", "XRANGE", stream, replicated, replicated),
			[replicated, "event", "before-partition"].join("\n"),
		);
	});

	await redis("primary", "XGROUP", "CREATE", stream, "workers", "0");
	const delivered = await redis(
		"primary",
		"XREADGROUP",
		"GROUP",
		"workers",
		"worker-1",
		"COUNT",
		"1",
		"STREAMS",
		stream,
		">",
	);

	assert.ok(delivered.split("\n").includes(replicated));
	const pending = () =>
		redis(
			"replica",
			"XPENDING",
			stream,
			"workers",
			replicated,
			replicated,
			"1",
		);

	await eventually(async () => {
		assert.deepEqual((await pending()).split("\n").slice(0, 2), [
			replicated,
			"worker-1",
		]);
	});
	const replica = await lab.compose("ps", "-q", "replica");
	const network = `${lab.project}_default`;

	await lab.docker("network", "disconnect", network, replica);
	await redis("primary", "CLIENT", "KILL", "TYPE", "replica");
	await eventually(async () => {
		assert.match(
			await redis("primary", "INFO", "replication"),
			/connected_slaves:0\b/,
		);
	});
	const primaryOnly = await redis(
		"primary",
		"XADD",
		stream,
		"*",
		"event",
		"during-partition",
	);

	assert.match(primaryOnly, /^\d+-\d+$/);
	const trigger = performance.now();

	await lab.compose("kill", "-s", "SIGKILL", "primary");
	await redis("replica", "REPLICAOF", "NO", "ONE");
	assert.equal(
		await redis("replica", "XRANGE", stream, replicated, replicated),
		[replicated, "event", "before-partition"].join("\n"),
	);
	assert.equal(
		await redis("replica", "XRANGE", stream, primaryOnly, primaryOnly),
		"",
	);
	assert.match(
		await redis("replica", "XADD", stream, "*", "event", "after-promotion"),
		/^\d+-\d+$/,
	);
	assert.deepEqual((await pending()).split("\n").slice(0, 2), [
		replicated,
		"worker-1",
	]);
	assert.equal(
		await redis("replica", "XACK", stream, "workers", replicated),
		"1",
	);
	const promotedWriteMs = Math.ceil(performance.now() - trigger);

	// Reopen the old primary while its replica link is disconnected to read its own AOF.
	await lab.compose("start", "primary");
	await eventually(async () => {
		assert.equal(
			await redis("primary", "XRANGE", stream, primaryOnly, primaryOnly),
			[primaryOnly, "event", "during-partition"].join("\n"),
		);
	});

	return {
		settings,
		replicated,
		primaryOnly,
		missingOnPromotion: 1,
		presentAfterOldPrimaryRestart: true,
		settledPendingOnReplica: replicated,
		promotedProgressMs: promotedWriteMs,
	};
}
