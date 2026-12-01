import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { TopologyManifest } from "@joaofnds/flume";
import { RedisAddresses } from "@joaofnds/flume-redis";
import { createClient } from "redis";
import { redisAdminUrl } from "../benchmark/bench-endpoints";
import type { Deployment } from "../benchmark/bench-topology";

const consumer = "dead-replica";

export async function holdInDeadConsumer(
	deployment: Extract<Deployment, { system: "redis" }>,
	records: number,
	minIdleTime: number,
) {
	const manifest = new TopologyManifest(deployment.declaration);
	const { topic, subscriptions } = manifest.topics[0];
	const addresses = new RedisAddresses(manifest.generation);
	const stream = addresses.stream(topic);

	const admin = createClient({
		url: redisAdminUrl,
		RESP: 2,
		socket: { connectTimeout: 2000, reconnectStrategy: false },
	}).on("error", () => {});
	await admin.connect();

	try {
		const groups = subscriptions.map((member) => addresses.group(member, ""));
		for (const group of groups) {
			const reply = await admin.xReadGroup(
				group,
				consumer,
				{ key: stream, id: ">" },
				{ COUNT: records },
			);
			assert.equal(reply?.[0]?.messages.length, records, "dead consumer read");
		}
		const heldAt = performance.now();

		await delay(minIdleTime + 1000);

		const pending = await Promise.all(
			groups.map(async (group) => {
				const eligible = await admin.xPendingRange(
					stream,
					group,
					"-",
					"+",
					records + 1,
					{ IDLE: minIdleTime },
				);
				assert.equal(eligible.length, records, "pending set past minIdleTime");
				assert.ok(eligible.every((entry) => entry.consumer === consumer));

				return {
					group,
					consumer,
					entries: eligible.length,
					first: eligible[0].id,
					last: eligible[eligible.length - 1].id,
				};
			}),
		);
		return { minIdleTime, heldMs: performance.now() - heldAt, pending };
	} finally {
		await admin.close();
	}
}
