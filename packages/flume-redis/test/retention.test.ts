import { expect, test } from "bun:test";
import { createClient } from "redis";
import { RedisAddresses } from "../src/redis-addresses";
import { RedisRetention } from "../src/redis-retention";
import { RedisTopologyAdmin } from "../src/redis-topology-admin";
import { fixtureManifest, REDIS_URL } from "./support/harness";

test("trims only a bounded settled prefix across all groups and replays at the same cutoff", async () => {
	const manifest = fixtureManifest([
		{
			name: "orders",
			subscriptions: ["a", "b", "c"].map((name) => ({
				name,
				startFrom: "beginning",
			})),
		},
	]);
	const client = createClient({ url: REDIS_URL, RESP: 2 });
	await client.connect();
	try {
		const addresses = new RedisAddresses(manifest.generation);
		const admin = new RedisTopologyAdmin(client, manifest, crypto.randomUUID());
		const receipt = await admin.provisionRoutes();
		const partition = manifest.topics[0];
		const stream = addresses.stream(partition.topic);
		const groups = partition.subscriptions.map((member) =>
			addresses.group(member, ""),
		);
		const retention = new RedisRetention(client, manifest, receipt);
		for (const member of partition.subscriptions.slice(0, 2))
			await admin.enroll(member, await admin.captureFrontier(member));
		for (let i = 1; i <= 12; i++)
			await client.xAdd(stream, `${i}-0`, { payload: "x" });
		const incomplete = await retention.membershipRevision();
		await expect(
			retention.inspectTrim(partition.topic, incomplete, 3, "13-0"),
		).rejects.toMatchObject({ reason: "missing-topology" });
		const late = partition.subscriptions[2];
		await admin.enroll(late, await admin.captureFrontier(late));
		const epoch = await retention.membershipRevision();
		expect(epoch).toBeGreaterThan(incomplete);
		await expect(
			retention.inspectTrim(partition.topic, incomplete, 3, "13-0"),
		).rejects.toMatchObject({ reason: "refused" });
		expect(
			await retention.inspectTrim(partition.topic, epoch, 3, "13-0"),
		).toMatchObject({ selected: 0, state: "pinned", depth: 12 });
		for (const [i, group] of groups.entries()) {
			const deliveries = await client.xReadGroup(
				group,
				"worker",
				[{ key: stream, id: ">" }],
				{ COUNT: i === 2 ? 10 : 12 },
			);
			const confirmed = (deliveries?.[0].messages ?? [])
				.map((msg) => msg.id)
				.filter((id) => i !== 1 || id !== "8-0");
			expect(await client.xAck(stream, group, confirmed)).toBe(
				confirmed.length,
			);
		}
		expect(
			await retention.inspectTrim(partition.topic, epoch, 3, null),
		).toMatchObject({ state: "pinned", selected: 0 });
		const first = await retention.inspectTrim(
			partition.topic,
			epoch,
			3,
			"13-0",
		);
		expect(first).toMatchObject({
			cutoff: "4-0",
			selected: 3,
			state: "settled",
			pending: 1,
			lag: 2,
		});
		// An out-of-profile cursor rewind leaves the recorded rows present but pinned.
		await client.xGroupSetId(stream, groups[0], "0-0");
		await expect(retention.trim(first)).rejects.toMatchObject({
			reason: "refused",
		});
		expect(await client.xLen(stream)).toBe(12);
		await client.sendCommand([
			"XGROUP",
			"SETID",
			stream,
			groups[0],
			"12-0",
			"ENTRIESREAD",
			"12",
		]);
		expect(await retention.trim(first)).toBe(3);
		expect(await retention.trim(JSON.parse(JSON.stringify(first)))).toBe(0);
		expect(
			await retention.trim(
				await retention.inspectTrim(partition.topic, epoch, 3, "13-0"),
			),
		).toBe(3);
		expect(
			await retention.trim(
				await retention.inspectTrim(partition.topic, epoch, 3, "13-0"),
			),
		).toBe(1);
		const pinned = await retention.inspectTrim(
			partition.topic,
			epoch,
			3,
			"13-0",
		);
		expect(pinned).toMatchObject({
			state: "pinned",
			selected: 0,
			pending: 1,
			lag: 2,
		});
		expect((await client.xRange(stream, "-", "+", { COUNT: 1 }))?.[0].id).toBe(
			"8-0",
		);
		await client.xAck(stream, groups[1], "8-0");
		const next = await retention.inspectTrim(partition.topic, epoch, 3, "13-0");
		await client.xGroupCreate(stream, "foreign", "0-0"); // Native XGROUP doesn't invalidate WATCH on the stream.
		await expect(retention.trim(next)).rejects.toMatchObject({
			reason: "refused",
		});
		await client.xGroupDestroy(stream, "foreign");
		const other = new RedisRetention(client, manifest, receipt);
		expect(await other.trim(next)).toBe(3);
		expect(
			(await client.xRange(stream, "-", "+"))?.map((entry) => entry.id),
		).toEqual(["11-0", "12-0"]);
		await client.xGroupDestroy(stream, groups[2]);
		await expect(retention.trim(next)).rejects.toMatchObject({
			reason: "missing-topology",
		});
		expect(await client.xLen(stream)).toBe(2);
	} finally {
		await client.close();
	}
});

test("an authorized membership mutation after the native inspection invalidates the pending trim EXEC", async () => {
	const manifest = fixtureManifest([
		{ name: "orders", subscriptions: [{ name: "a", startFrom: "beginning" }] },
	]);
	const client = createClient({ url: REDIS_URL, RESP: 2 }),
		interloper = client.duplicate();
	await Promise.all([client.connect(), interloper.connect()]);
	try {
		const admin = new RedisTopologyAdmin(client, manifest, crypto.randomUUID());
		const receipt = await admin.provisionRoutes();
		const partition = manifest.topics[0],
			member = partition.subscriptions[0];
		await admin.enroll(member, await admin.captureFrontier(member));
		const addresses = new RedisAddresses(manifest.generation),
			stream = addresses.stream(partition.topic),
			group = addresses.group(member, "");
		await client.xAdd(stream, "1-0", { payload: "guarded" });
		await client.xReadGroup(group, "worker", [{ key: stream, id: ">" }]);
		await client.xAck(stream, group, "1-0");
		const controlled = new RedisRetention(
			{
				sendCommand: (args) => client.sendCommand(args),
				watch: (keys) => client.watch(keys),
				unwatch: () => client.unwatch(),
				multi() {
					const tx = client.multi();
					return {
						addCommand(args) {
							tx.addCommand(args);
						},
						async exec() {
							const changed = await interloper
								.multi()
								.xGroupDestroy(stream, group)
								.incr(addresses.membershipRevision)
								.exec();
							expect(Number(changed[0])).toBe(1);
							return tx.exec();
						},
					};
				},
			},
			manifest,
			receipt,
		);
		const epoch = await controlled.membershipRevision(),
			intent = await controlled.inspectTrim(partition.topic, epoch, 4, "2-0");
		await expect(controlled.trim(intent)).rejects.toThrow();
		expect(await client.xLen(stream)).toBe(1);
		await expect(controlled.trim(intent)).rejects.toMatchObject({
			reason: "refused",
		});
	} finally {
		await Promise.all([client.close(), interloper.close()]);
	}
});
