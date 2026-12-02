import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { RetryPolicy, Subscription, TopologyManifest } from "@joaofnds/flume";
import { waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import {
	RedisAddresses,
	RedisStreamsBroker,
	RedisTopologyAdmin,
} from "../src/index";
import { RedisBroadcastAuthority } from "../src/redis-broadcast-authority";
import { REDIS_URL } from "./support/harness";
import { runtimeUser } from "./support/runtime-user";

// Bun runs no afterAll in a file whose tests a filter skips, so the
// directory is made in beforeAll, which that run skips too.
let childDirectory: string | undefined;
let executable: Promise<string>;
beforeAll(() => {
	childDirectory = mkdtempSync(join(tmpdir(), "flume-broadcast-claim-"));
	executable = Bun.build({
		entrypoints: [join(__dirname, "support/broadcast-claim-child.ts")],
		outdir: childDirectory,
		target: "node",
		format: "cjs",
	}).then((result) => result.outputs[0].path);
});
afterAll(() => {
	if (childDirectory) rmSync(childDirectory, { recursive: true, force: true });
});
function worker(entry: string, configuration: unknown) {
	const child = spawn("node", [entry], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	const lines = createInterface({ input: child.stdout })[
		Symbol.asyncIterator
	]();
	const exited = once(child, "exit");
	child.stdin.write(`${JSON.stringify(configuration)}\n`);
	return {
		next: async () => {
			const line = await lines.next();
			if (line.done) throw new Error("worker exited before reporting result");
			return line.value;
		},
		go: () => child.stdin.write("go\n"),
		stop: async () => {
			child.stdin.end("stop\n");
			expect(await exited).toEqual([0, null]);
		},
		kill: async () => {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
			await exited;
		},
	};
}

test("only one authenticated process with a copied grant dials a reader; old and fresh holders cannot reuse it", async () => {
	const definition = {
		generation: crypto.randomUUID(),
		topics: [
			{
				name: "orders",
				subscriptions: [
					{
						name: "notify",
						delivery: "broadcast" as const,
						instanceId: "one",
						startFrom: "beginning" as const,
					},
				],
			},
		],
	};
	const manifest = new TopologyManifest(definition),
		member = manifest.topics[0].subscriptions[0];
	const admin = createClient({ url: REDIS_URL, RESP: 2 });
	await admin.connect();
	const close = new AsyncDisposableStack();
	close.defer(() => admin.close());
	using proxy = await FaultProxy.start(REDIS_URL);
	const reclaim = {
		minIdleTime: 30000,
		interval: 250,
		throughputThreshold: 1000,
	};
	const addresses = new RedisAddresses(manifest.generation),
		stream = addresses.stream(member.topic),
		group = addresses.group(member, "one");
	try {
		const operator = new RedisTopologyAdmin(
			admin,
			manifest,
			crypto.randomUUID(),
			reclaim,
		);
		const receipt = await operator.provisionRoutes();
		await operator.enroll(member, await operator.captureFrontier(member));
		const initial = await runtimeUser(
			admin,
			manifest,
			receipt,
			reclaim,
			member,
		);
		close.defer(initial.close);
		const options = {
			redis: {
				url: proxy.url,
				username: initial.username,
				password: initial.password,
				socket: { reconnectStrategy: false as const },
			},
			registration: receipt,
			broadcastGrants: initial.grants,
			reclaim,
			readTimeout: 50,
			readCount: 1,
		};
		const entry = await executable;
		const children = [
			worker(entry, { definition, options }),
			worker(entry, { definition, options }),
		];
		for (const child of children) close.defer(child.kill);
		expect(await Promise.all(children.map((c) => c.next()))).toEqual([
			"ready",
			"ready",
		]);
		expect(proxy.activeConnections).toBe(4);
		for (const child of children) child.go();
		const results = await Promise.all(children.map((c) => c.next()));
		expect([...results].sort()).toEqual(["admitted", "refused"]);
		expect(proxy.activeConnections).toBe(5);
		const id = await admin.xAdd(stream, "*", { payload: "retained" });
		expect(await children[results.indexOf("admitted")].next()).toBe(
			"received 1",
		);
		expect((await admin.xPendingRange(stream, group, id, id, 1))[0].id).toBe(
			id,
		);
		const claim = addresses.claimKey(initial.grants[0].issuanceId);
		const native = createClient({ ...options.redis, url: REDIS_URL });
		native.on("error", () => {});
		await native.connect();
		close.defer(async () => {
			if (native.isOpen) await native.close();
		});
		expect(Number(await native.setNX(claim, "copy"))).toBe(0);
		for (const cmd of [
			["SET", claim, "copy", "PX", "1"],
			["PEXPIRE", claim, "1"],
			["DEL", claim],
			["SETNX", addresses.claimKey(crypto.randomUUID()), "copy"],
		])
			await expect(native.sendCommand(cmd)).rejects.toThrow("NOPERM");
		expect(await admin.pTTL(claim)).toBe(-1);
		await Promise.all(children.map((c) => c.stop()));
		await waitFor(() => proxy.activeConnections === 0);
		const fresh = new RedisStreamsBroker({ ...options, manifest });
		await fresh.connect();
		const binding = new Subscription({
			...member,
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
			handler: { async handle() {} },
		});
		await expect(fresh.prepare(binding, async () => {})).rejects.toMatchObject({
			reason: "refused",
		});
		expect(proxy.activeConnections).toBe(2);
		await fresh.close();
		await expect(
			runtimeUser(
				admin,
				manifest,
				receipt,
				reclaim,
				member,
				initial.grants[0].issuanceId,
			),
		).rejects.toThrow();
		await initial.close();
		await expect(native.xAck(stream, group, id)).rejects.toThrow();
		const next = await runtimeUser(
			admin,
			manifest,
			receipt,
			reclaim,
			member,
			initial.grants[0].issuanceId,
		);
		close.defer(next.close);
		const [old] = await admin.xPendingRange(stream, group, id, id, 1);
		await admin.sendCommand([
			"XCLAIM",
			stream,
			group,
			old.consumer,
			"0",
			id,
			"IDLE",
			"120000",
			"JUSTID",
		]);
		const successor = new RedisStreamsBroker({
			...options,
			manifest,
			redis: {
				url: REDIS_URL,
				username: next.username,
				password: next.password,
			},
			broadcastGrants: next.grants,
		});
		await successor.connect();
		close.defer(() => successor.close());
		const observed = Promise.withResolvers<number>();
		await successor.consume(binding, async (msg) => {
			await msg.ack();
			observed.resolve(msg.deliveryCount);
		});
		expect(await observed.promise).toBeGreaterThan(1);
		expect((await admin.xPending(stream, group)).pending).toBe(0);
		expect(await admin.xLen(stream)).toBe(1);
		const issuance = new RedisBroadcastAuthority(
			admin,
			manifest,
			receipt,
			reclaim,
		);
		await issuance.verify(next.grants[0]);
		await admin.del(addresses.activeGrantKey(group));
		await expect(issuance.verify(next.grants[0])).rejects.toMatchObject({
			reason: "refused",
		});
		expect(await admin.exists(addresses.activeGrantKey(group))).toBe(0);
	} finally {
		await close.disposeAsync();
	}
});

test("a missing grant or an unconfirmed claim starts no reader, and a consumed issuance stays spent", async () => {
	const manifest = new TopologyManifest({
		generation: crypto.randomUUID(),
		topics: [
			{
				name: "orders",
				subscriptions: [
					{ name: "notify", delivery: "broadcast", instanceId: "one" },
				],
			},
		],
	});
	const member = manifest.topics[0].subscriptions[0];
	const admin = createClient({ url: REDIS_URL, RESP: 2 });
	await admin.connect();
	const cleanup = new AsyncDisposableStack();
	cleanup.defer(() => admin.close());
	let dials = 0;
	using proxy = await FaultProxy.start(REDIS_URL, () => {
		dials++;
	});
	try {
		const topology = new RedisTopologyAdmin(
			admin,
			manifest,
			crypto.randomUUID(),
		);
		const registration = await topology.provisionRoutes();
		await topology.enroll(member, await topology.captureFrontier(member));
		const user = await runtimeUser(
			admin,
			manifest,
			registration,
			undefined,
			member,
		);
		cleanup.defer(user.close);
		const options = {
			manifest,
			registration,
			redis: {
				url: proxy.url,
				username: user.username,
				password: user.password,
				socket: { reconnectStrategy: false as const },
			},
			transport: { settlement: { timeoutMs: 180 } },
		};
		const binding = new Subscription({
			...member,
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
			handler: { async handle() {} },
		});
		const bare = new RedisStreamsBroker(options);
		await bare.connect();
		cleanup.defer(() => bare.close());
		const { grants } = user;
		await expect(bare.prepare(binding, async () => {})).rejects.toMatchObject({
			reason: "refused",
		});
		expect(dials).toBe(2);
		await bare.close();
		const first = new RedisStreamsBroker({
			...options,
			broadcastGrants: grants,
		});
		await first.connect();
		cleanup.defer(() => first.close());
		const dropped = proxy.dropRepliesAfter("SETNX");
		const failed = first
			.prepare(binding, async () => {})
			.then(
				() => false,
				() => true,
			);
		await dropped;
		expect(await failed).toBe(true);
		expect(dials).toBe(4);
		const addresses = new RedisAddresses(manifest.generation);
		expect(await admin.exists(addresses.claimKey(grants[0].issuanceId))).toBe(
			1,
		);
		proxy.resume();
		await first.close();
		const reset = new RedisStreamsBroker({
			...options,
			broadcastGrants: grants,
		});
		await reset.connect();
		cleanup.defer(() => reset.close());
		await expect(reset.prepare(binding, async () => {})).rejects.toMatchObject({
			reason: "refused",
		});
		expect(dials).toBe(6);
		expect(
			(
				await admin.xInfoConsumers(
					addresses.stream(member.topic),
					addresses.group(member, "one"),
				)
			).length,
		).toBe(0);
	} finally {
		await cleanup.disposeAsync();
	}
});
