import { expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { createClient } from "redis";
import { RedisAddresses } from "../src/redis-addresses";
import { RedisRetentionOperator } from "../src/redis-retention-operator";
import { RedisTopologyOperator } from "../src/redis-topology-operator";
import { fixtureManifest, REDIS_URL } from "./support/harness";

it("reopens a registered deployment only when its effective native reclaim policy matches", async () => {
	const directory = await mkdtemp(join(tmpdir(), "flume-redis-policy-"));
	const client = createClient({ url: REDIS_URL, RESP: 2 });
	try {
		await client.connect();
		const path = join(directory, "journal");
		const manifest = fixtureManifest();
		const initial = new RedisTopologyOperator(
			DeploymentJournal.create(path, "jobs"),
			client,
			manifest,
		);
		const expected = await initial.provisionRoutes();
		const reopen = (settings: {
			staggerMs?: number;
			throughputThreshold?: number;
		}) =>
			new RedisTopologyOperator(
				DeploymentJournal.open(path, "jobs"),
				client,
				manifest,
				settings,
			);
		expect(
			await reopen({ throughputThreshold: 500 }).provisionRoutes(),
		).toEqual(expected);
		await expect(reopen({ staggerMs: 0 }).provisionRoutes()).rejects.toThrow(
			"registered topology contract differs",
		);
	} finally {
		if (client.isOpen) await client.close();
		await rm(directory, { recursive: true });
	}
});

it("keeps the captured Redis trim pending while the evidence host is blocked, then rechecks before deleting", async () => {
	const dir = await mkdtemp(join(tmpdir(), "flume-redis-evidence-")),
		path = join(dir, "journal");
	const client = createClient({ url: REDIS_URL, RESP: 2 });
	await client.connect();
	const held = Promise.withResolvers<string>();
	try {
		const journal = DeploymentJournal.create(path, "redis");
		const manifest = fixtureManifest([
			{
				name: "jobs",
				subscriptions: [{ name: "worker", startFrom: "beginning" }],
			},
		]);
		const registration = await new RedisTopologyOperator(
			journal,
			client,
			manifest,
		).provision();
		const { topic, subscriptions } = manifest.topics[0],
			addresses = new RedisAddresses(manifest.generation),
			stream = addresses.stream(topic),
			group = addresses.group(subscriptions[0], "");
		const id = await client.xAdd(stream, "1-0", { payload: "done" });
		await client.xReadGroup(group, "worker", [{ key: stream, id: ">" }], {
			COUNT: 1,
		});
		expect(await client.xAck(stream, group, id)).toBe(1);
		await client.xAdd(stream, "2-0", { payload: "unread" });
		let calls = 0,
			signal: AbortSignal | undefined;
		const evidence = {
			timeoutMs: 250,
			before: async (_input: unknown, stop: AbortSignal) => {
				calls++;
				if (calls !== 2) return "2-0";
				signal = stop;
				return held.promise;
			},
		};
		const revision = journal.status().revision;
		const operator = new RedisRetentionOperator(
			journal,
			client,
			manifest,
			registration,
			evidence,
		);
		await expect(operator.trim(topic, revision)).rejects.toMatchObject({
			reason: "timeout",
		});
		expect(signal?.aborted).toBe(true);
		expect(journal.status().pending?.kind).toBe("redis.trim");
		expect(await client.xLen(stream)).toBe(2);
		const next = new RedisRetentionOperator(
			DeploymentJournal.open(path, "redis"),
			client,
			manifest,
			registration,
			evidence,
		);
		await expect(next.trim(topic, revision)).rejects.toMatchObject({
			reason: "busy",
		});
		expect(calls).toBe(2);
		held.resolve("2-0");
		await setImmediate();
		expect(await client.xLen(stream)).toBe(2);
		expect(await next.trim(topic, revision)).toMatchObject({ removed: 1 });
		expect(
			(await client.xRange(stream, "-", "+"))?.map((row) => row.id),
		).toEqual(["2-0"]);
		expect(calls).toBe(3);
	} finally {
		held.resolve("2-0");
		await setImmediate();
		await client.close();
		await rm(dir, { recursive: true });
	}
});

it("pins generation A when only generation B has effect evidence, even if a caller changes the receipt after binding", async () => {
	const directory = await mkdtemp(join(tmpdir(), "flume-redis-evidence-"));
	const client = createClient({ url: REDIS_URL, RESP: 2 });
	try {
		await client.connect();
		const journal = DeploymentJournal.create(
			join(directory, "journal"),
			"ledger",
		);
		const topics = [
			{
				name: "jobs",
				subscriptions: [{ name: "worker", startFrom: "beginning" as const }],
			},
		];
		const first = fixtureManifest(topics),
			second = fixtureManifest(topics);
		const firstReceipt = await new RedisTopologyOperator(
			journal,
			client,
			first,
		).provision();
		const secondReceipt = await new RedisTopologyOperator(
			journal,
			client,
			second,
		).provision();
		const { topic, subscriptions } = first.topics[0],
			addresses = new RedisAddresses(first.generation);
		const stream = addresses.stream(topic),
			group = addresses.group(subscriptions[0], "");
		const firstRow = await client.xAdd(stream, "1-0", {
			payload: "requires effect",
		});
		await client.xReadGroup(group, "worker", [{ key: stream, id: ">" }]);
		expect(await client.xAck(stream, group, firstRow)).toBe(1);
		await client.xAdd(stream, "2-0", { payload: "unread" });
		const otherAddresses = new RedisAddresses(second.generation),
			otherStream = otherAddresses.stream(topic),
			otherGroup = otherAddresses.group(second.topics[0].subscriptions[0], "");
		await client.xAdd(otherStream, firstRow, {
			payload: "other generation effect",
		});
		await client.xReadGroup(otherGroup, "worker", [
			{ key: otherStream, id: ">" },
		]);
		expect(await client.xAck(otherStream, otherGroup, firstRow)).toBe(1);
		expect(
			() =>
				new RedisRetentionOperator(journal, client, first, secondReceipt, {
					before: async () => "2-0",
				}),
		).toThrow();
		const caller = { ...firstReceipt },
			covered = new Set([second.generation]),
			observed: string[] = [];
		const operator = new RedisRetentionOperator(
			journal,
			client,
			first,
			caller,
			{
				before: async ({ registration }) => {
					observed.push(registration.generation);
					expect(Object.isFrozen(registration)).toBe(true);
					return covered.has(registration.generation) ? "2-0" : undefined;
				},
			},
		);
		caller.generation = secondReceipt.generation;
		const noEvidence = await operator.trim(topic, journal.status().revision);
		expect(await client.xLen(stream)).toBe(2);
		expect(noEvidence).toMatchObject({ removed: 0, state: "pinned" });
		covered.add(first.generation);
		const confirmed = await operator.trim(topic, journal.status().revision);
		expect(confirmed).toMatchObject({ removed: 1, cutoff: "1-1" });
		expect(
			(await client.xRange(stream, "-", "+"))?.map((row) => row.id),
		).toEqual(["2-0"]);
		expect(new Set(observed)).toEqual(new Set([first.generation]));
		expect(Object.isFrozen(firstReceipt)).toBe(true);
	} finally {
		if (client.isOpen) await client.close();
		await rm(directory, { recursive: true });
	}
});

it("requires independent replay evidence and keeps a replay PEL hole at an already settled live position", async () => {
	const dir = await mkdtemp(join(tmpdir(), "flume-redis-route-evidence-"));
	const client = createClient({ url: REDIS_URL, RESP: 2 });
	await client.connect();
	try {
		const journal = DeploymentJournal.create(join(dir, "journal"), "ledger");
		const manifest = fixtureManifest([
			{
				name: "orders",
				subscriptions: [{ name: "ship", startFrom: "beginning" }],
			},
		]);
		const receipt = await new RedisTopologyOperator(
			journal,
			client,
			manifest,
		).provision();
		const member = manifest.topics[0].subscriptions[0];
		const addresses = new RedisAddresses(manifest.generation);
		const live = addresses.stream(member.topic),
			replay = addresses.replay(member.parking),
			group = addresses.group(member, "");
		for (const key of [live, replay]) {
			for (const id of ["1-0", "2-0", "3-0"])
				await client.xAdd(key, id, { payload: "bytes" });
			await client.xReadGroup(group, "worker", [{ key, id: ">" }], {
				COUNT: 3,
			});
			await client.xAck(
				key,
				group,
				key === replay ? ["1-0", "3-0"] : ["1-0", "2-0", "3-0"],
			);
		}
		const before = async () => "4-0";
		const liveOnly = new RedisRetentionOperator(
			journal,
			client,
			manifest,
			receipt,
			{ before },
		);
		expect(
			await liveOnly.trimReplay(member.parking, journal.status().revision),
		).toMatchObject({ removed: 0, state: "pinned" });
		expect(
			await liveOnly.trim(member.topic, journal.status().revision),
		).toMatchObject({ removed: 3 });
		expect(await client.xLen(replay)).toBe(3);
		const both = new RedisRetentionOperator(
			journal,
			client,
			manifest,
			receipt,
			{
				before,
				beforeReplay: async (input) => {
					expect([
						input.stream,
						input.route,
						input.member.parking.key(),
						input.enrolledAt,
					]).toEqual([replay, "replay", member.parking.key(), "0-0"]);
					return "4-0";
				},
			},
		);
		expect(
			await both.trimReplay(member.parking, journal.status().revision),
		).toMatchObject({ removed: 1, cutoff: "2-0" });
		expect((await client.xPendingRange(replay, group, "-", "+", 1))[0].id).toBe(
			"2-0",
		);
		await client.xAck(replay, group, "2-0");
		expect(
			await both.trimReplay(member.parking, journal.status().revision),
		).toMatchObject({ removed: 2 });
		await client.xAdd(replay, "4-0", { payload: "new" });
		expect(
			(
				await client.xReadGroup(group, "worker", [{ key: replay, id: ">" }])
			)?.[0].messages[0].id,
		).toBe("4-0");
	} finally {
		await client.close();
		await rm(dir, { recursive: true });
	}
});
