import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { PublishOutcomeError, TopologyManifest } from "@joaofnds/flume";
import { createClient } from "redis";
import {
	RedisAddresses,
	RedisStreamsBroker,
	RedisTopologyAdmin,
} from "../src/index";
import { RedisBroadcastAuthority } from "../src/redis-broadcast-authority";
import { RedisPressure } from "../src/redis-pressure";
import { RedisPressureConnection } from "../src/redis-pressure-connection";
import { RedisRetention } from "../src/redis-retention";
import { parkingPressure } from "./parking-pressure";
import { fleetPressure } from "./pressure-fleet";

const exec = promisify(execFile);
const password = randomUUID();
const project = `flume-redis-pressure-${randomUUID()}`;
const interruption = new AbortController();
const abort = () =>
	interruption.abort(new Error("local qualification interrupted"));
process.once("SIGINT", abort);
process.once("SIGTERM", abort);
const localEndpoint = (async () => {
	const endpoint =
		process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT
			? process.env.DOCKER_HOST
			: (
					await exec("docker", [
						"context",
						"inspect",
						"--format",
						"{{.Endpoints.docker.Host}}",
					])
				).stdout.trim();
	assert.match(endpoint, /^unix:\/\/\//, "requires a local Docker socket");

	return endpoint;
})();

async function compose(...args: string[]) {
	const endpoint = await localEndpoint;
	const { stdout } = await exec(
		"docker",
		[
			"--host",
			endpoint,
			"compose",
			"-p",
			project,
			"-f",
			"qualification/compose.yaml",
			...args,
		],
		{
			env: {
				...process.env,
				DOCKER_HOST: "",
				DOCKER_CONTEXT: "",
				FLUME_ADMIN_HASH: createHash("sha256").update(password).digest("hex"),
			},
			timeout: 60_000,
			signal: args.includes("down") ? undefined : interruption.signal,
		},
	);
	return stdout.trim();
}
async function failAclSave(save: () => Promise<unknown>): Promise<unknown> {
	const replica = (...args: string[]) =>
		compose("--profile", "fleet", "exec", "-T", "replica", ...args);
	await replica(
		"sh",
		"-ec",
		"mv /data/users.acl /data/held.acl && mkdir /data/users.acl",
	);
	try {
		return await save();
	} finally {
		await replica(
			"sh",
			"-ec",
			"rmdir /data/users.acl && mv /data/held.acl /data/users.acl",
		);
	}
}
async function restartReplica(): Promise<string> {
	await compose("--profile", "fleet", "restart", "replica");
	const address = await compose(
		"--profile",
		"fleet",
		"port",
		"replica",
		"6379",
	);
	assert.match(address, /^127\.0\.0\.1:\d+$/);
	return `redis://${address}`;
}
const manifest = new TopologyManifest({
	generation: randomUUID(),
	topics: [
		{
			name: "orders",
			subscriptions: [
				{ name: "effects", startFrom: "beginning" },
				{
					name: "archive",
					startFrom: "beginning",
					delivery: "broadcast",
					instanceId: "archiver",
				},
			],
		},
	],
});
const partition = manifest.topics[0],
	topic = partition.topic;
const addresses = new RedisAddresses(manifest.generation);
const stream = addresses.stream(topic);
const groups = partition.subscriptions.map((member) =>
	addresses.group(member, member.instanceId ?? ""),
);
const parking = partition.subscriptions.map((member) =>
	addresses.stream(member.parking),
);
const runtimeUsers = ["pressure-a", "pressure-b"];
const frame = Buffer.alloc(60 * 1024, 1);
const thresholdIntervalMs = 50;
function nextId(id: string) {
	const [ms, seq] = id.split("-");
	return `${ms}-${BigInt(seq) + 1n}`;
}
async function denied(attempt: Promise<void>, prefix: string) {
	const error = await attempt.then(
		() => undefined,
		(e: unknown) => e,
	);
	assert.ok(
		error instanceof PublishOutcomeError && error.outcome === "rejected",
		"native refusal must reach the caller",
	);
	assert.ok(
		error.cause instanceof Error && error.cause.message.startsWith(prefix),
		`expected native ${prefix}`,
	);
}
async function exercise(url: string) {
	const admin = createClient({
		url,
		password,
		RESP: 2,
		socket: { reconnectStrategy: false },
	});
	admin.on("error", () => {});
	await admin.connect();
	const cleanup = new AsyncDisposableStack();
	cleanup.defer(() => admin.close());
	try {
		const enrollment = new RedisTopologyAdmin(admin, manifest, randomUUID());
		const receipt = await enrollment.provisionRoutes();
		for (const member of partition.subscriptions)
			await enrollment.enroll(member, await enrollment.captureFrontier(member));
		const creds = randomUUID();
		const archiver = partition.subscriptions.find(
			(member) => member.instanceId === "archiver",
		);
		assert.ok(archiver);
		const grant = {
			authority: receipt.authority,
			generation: manifest.generation,
			member: archiver.parking.key(),
			issuanceId: randomUUID(),
			principal: runtimeUsers[1],
		};
		const issuance = new RedisBroadcastAuthority(admin, manifest, receipt);
		const claim = addresses.claimKey(grant.issuanceId);
		const runtime: RedisStreamsBroker[] = [];
		const native: ReturnType<typeof redisData>[] = [];
		function redisData(username: string) {
			return createClient({
				url,
				username,
				password: creds,
				RESP: 2,
				socket: { reconnectStrategy: false },
			});
		}
		const replay = addresses.replay(partition.subscriptions[0].parking);
		const keys = [
			`~${stream}`,
			`~${replay}`,
			...parking.map((key) => `~${key}`),
		];

		for (const user of runtimeUsers) {
			await admin.sendCommand([
				"ACL",
				"SETUSER",
				user,
				"reset",
				"on",
				`>${creds}`,
				addresses.aclPattern,
				"+get",
				"+time",
				"+watch",
				"+unwatch",
				"+multi",
				"+exec",

				`(+hget +hmget +hset +hdel +hsetnx ${(user === grant.principal ? [archiver] : partition.subscriptions).map((m) => `~${addresses.parkingState(m.parking)}`).join(" ")})`,
				`(+get +set +del ${(user === grant.principal ? [archiver] : partition.subscriptions).map((m) => `~${addresses.parkingState(m.parking)}:attempt ~${addresses.parkingState(m.parking)}:slot:*`).join(" ")})`,
				"+acl|whoami",
				"+type",
				"+xinfo|groups",
				"+xinfo|stream",
				"+xpending",
				"+xreadgroup",
				"+xautoclaim",
				"+xclaim",
				"+xack",
				"+ping",
				"+client|setinfo",
				`(+xadd ${keys.join(" ")})`,
				...(user === grant.principal ? [`(+setnx ~${claim})`] : []),
			]);
			if (user === grant.principal) {
				const sibling = partition.subscriptions.find(
					(m) => m.instanceId === undefined,
				);
				assert.ok(sibling);
				const other = addresses.parkingState(sibling.parking);
				await admin.sendCommand([
					"ACL",
					"SETUSER",
					user,
					`(+hget +hmget +hset +hdel +hsetnx ~${other})`,
				]);
				await assert.rejects(issuance.install(grant, null));
				await admin.sendCommand([
					"ACL",
					"SETUSER",
					user,
					"clearselectors",
					`(+hget +hmget +hset +hdel +hsetnx ~${addresses.parkingState(archiver.parking)})`,
					`(+get +set +del ~${addresses.parkingState(archiver.parking)}:attempt ~${addresses.parkingState(archiver.parking)}:slot:*)`,
					`(+xadd ${keys.join(" ")})`,
					`(+setnx ~${claim})`,
				]);
				await issuance.install(grant, null);
			}
			const client = redisData(user);
			client.on("error", () => {});
			await client.connect();
			cleanup.defer(() => client.close());
			native.push(client);
			const broker = new RedisStreamsBroker({
				manifest,
				registration: receipt,
				redis: { url, username: user, password: creds },
				readTimeout: 100,
			});
			await broker.connect();
			cleanup.defer(() => broker.close());
			runtime.push(broker);
		}
		await admin.sendCommand(["ACL", "SAVE"]);
		const runId = /^run_id:([a-f0-9]{40})\r?$/m.exec(
			await admin.info("server"),
		)?.[1];
		assert.ok(runId);
		const session = cleanup.use(
			new RedisPressureConnection(runId, { url, password }),
		);
		const pressure = new RedisPressure(session, manifest, receipt, {
			maxMemoryBytes: 8 * 1024 * 1024,
			runtimeUsers: runtimeUsers.map((principal) => ({
				principal,
				live: [topic],
				parking: partition.subscriptions.map((member) => member.parking),
				replay: [partition.subscriptions[0].parking],
			})),
			adminUsers: ["default"],
		});
		await admin.sendCommand([
			"ACL",
			"SETUSER",
			"unexpected-role",
			"reset",
			"off",
		]);
		await assert.rejects(pressure.inspect());
		await admin.sendCommand(["ACL", "DELUSER", "unexpected-role"]);
		await admin.configSet("maxmemory-policy", "allkeys-lru");
		await assert.rejects(pressure.inspect());
		await admin.configSet("maxmemory-policy", "noeviction");
		const retention = new RedisRetention(admin, manifest, receipt);
		const epoch = await retention.membershipRevision();
		// A promotable endpoint must obey a domain pause while its own sample is low.
		const standby = await pressure.apply("pause");
		assert.ok(standby.usedBytes < standby.thresholdBytes);
		await Promise.all(
			runtime.map((broker) => denied(broker.publish(topic, frame), "NOPERM")),
		);
		assert.equal((await pressure.apply("resume")).state, "open");
		const cycles = [];
		let held: string | undefined;
		let safe: string | null = null;
		for (let index = 0; index < 2; index++) {
			const first = await pressure.inspect();
			assert.equal(first.state, "open");
			let observation = first,
				last = performance.now(),
				maxGap = 0;
			for (
				let batch = 0;
				observation.usedBytes < observation.thresholdBytes;
				batch++
			) {
				assert.ok(batch < 128, "bounded fixture never reached the watermark");
				await Promise.all([
					runtime[0].publish(topic, frame),
					runtime[1].publish(topic, frame),
				]);
				if (performance.now() - last >= thresholdIntervalMs) {
					observation = await pressure.inspect();
					const now = performance.now();
					maxGap = Math.max(maxGap, now - last);
					last = now;
				}
				await sleep(4, undefined, { signal: interruption.signal });
			}
			const triggered = performance.now();
			const paused = await pressure.apply("pause");
			assert.equal(paused.state, "paused");
			await issuance.verify(grant);
			assert.equal(
				Number(await native[1].setNX(claim, "pressure-held")),
				index === 0 ? 1 : 0,
			);
			const reactionMs = performance.now() - triggered;
			await assert.rejects(
				native[0].xAdd(replay, "*", { payload: "pressure" }),
				/NOPERM/,
			);
			const depth = await admin.xLen(stream);
			await Promise.all(
				runtime.map((broker) => denied(broker.publish(topic, frame), "NOPERM")),
			);
			assert.equal(await admin.xLen(stream), depth);
			await runtime[0].publish(
				partition.subscriptions[0].parking,
				Buffer.alloc(80 * 1024, 2),
			);
			// Every earlier entry is observed and confirmed by both independent work groups.
			if (held) {
				const claim = await native[0].xAutoClaim(
					stream,
					groups[0],
					"replacement",
					0,
					"0-0",
					{ COUNT: 1 },
				);
				assert.equal(claim.messages[0]?.id, held);
				assert.equal(await native[0].xAck(stream, groups[0], held), 1);
			}
			const all = await admin.xRange(stream, "-", "+");
			assert.ok(all && all.length > 3);
			const pendingId = all.at(-2)?.id,
				unreadId = all.at(-1)?.id;
			assert.ok(pendingId && unreadId);
			for (const [i, group] of groups.entries()) {
				const groupInfo = (await admin.xInfoGroups(stream)).find(
					(g) => g.name === group,
				);
				assert.ok(groupInfo);
				const remaining = await admin.xRange(
					stream,
					`(${groupInfo["last-delivered-id"]}`,
					"+",
				);
				assert.ok(remaining);
				const n = remaining.length - (i === 1 ? 1 : 0);
				const delivery = await native[i].xReadGroup(
					group,
					"worker",
					[{ key: stream, id: ">" }],
					{ COUNT: n },
				);
				const ids: string[] = (delivery?.[0].messages ?? [])
					.map((message) => message.id)
					.filter((id) => i !== 0 || id !== pendingId);
				if (ids.length)
					assert.equal(await native[i].xAck(stream, group, ids), ids.length);
			}
			held = pendingId;
			safe = pendingId;
			const intent = await retention.inspectTrim(topic, epoch, 64, safe);
			assert.ok(intent.selected > 0);
			const removed = await retention.trim(intent);
			assert.ok(removed > 0);
			assert.equal(
				(await admin.xPendingRange(stream, groups[0], held, held, 1))[0].id,
				held,
			);
			assert.equal(
				(await admin.xRange(stream, unreadId, unreadId))?.[0].id,
				unreadId,
			);
			const archive = await native[1].xReadGroup(
				groups[1],
				"archive-check",
				{ key: stream, id: ">" },
				{ COUNT: 1 },
			);
			assert.deepEqual(
				archive?.[0].messages.map((entry) => entry.id),
				[unreadId],
			);
			assert.equal(await native[1].xAck(stream, groups[1], unreadId), 1);
			const recovered = await pressure.apply("resume");
			assert.equal(recovered.state, "open");
			assert.ok(recovered.usedBytes < recovered.thresholdBytes);
			await Promise.all(runtime.map((broker) => broker.publish(topic, frame)));
			cycles.push({
				depth,
				thresholdBytes: paused.thresholdBytes,
				observedBytes: observation.usedBytes,
				maxSampleGapMs: Math.ceil(maxGap),
				reactionMs: Math.ceil(reactionMs),
				rssBytes: paused.rssBytes,
				excludedBytes: paused.excludedBytes,
				removed,
				afterBytes: recovered.usedBytes,
				pending: held,
				unread: unreadId,
			});
		}
		// Delay the operator once to exercise the server's actual hard limit.
		// Leave an older settled prefix available for recovery and a pending delivery to settle.
		assert.ok(held);
		const heldBefore = await admin.xPendingRange(
			stream,
			groups[0],
			held,
			held,
			1,
		);
		assert.equal(heldBefore.length, 1);
		let confirmed = 0;
		const base = await admin.xLen(stream);
		for (; confirmed < 256; confirmed++) {
			try {
				await runtime[confirmed % 2].publish(topic, frame);
			} catch (error) {
				assert.ok(
					error instanceof PublishOutcomeError &&
						error.outcome === "rejected" &&
						error.cause instanceof Error &&
						error.cause.message.startsWith("OOM"),
				);
				break;
			}
		}
		assert.ok(confirmed < 256);
		assert.equal(await admin.xLen(stream), base + confirmed);
		const atCeiling = await pressure.apply("pause");
		assert.equal(atCeiling.state, "paused");
		await Promise.all(
			runtime.map((broker) => denied(broker.publish(topic, frame), "NOPERM")),
		);
		assert.equal(await native[0].xAck(stream, groups[0], held), 1);
		let parkedAtCeiling = true;
		try {
			await runtime[0].publish(
				partition.subscriptions[0].parking,
				Buffer.alloc(80 * 1024),
			);
		} catch (error) {
			assert.ok(
				error instanceof PublishOutcomeError &&
					error.outcome === "rejected" &&
					error.cause instanceof Error &&
					error.cause.message.startsWith("OOM"),
			);
			parkedAtCeiling = false;
		}
		const intent = await retention.inspectTrim(topic, epoch, 64, nextId(held));
		const reclaimed = await retention.trim(intent);
		assert.ok(reclaimed > 0);
		return {
			sampleIntervalMs: thresholdIntervalMs,
			cycles,
			hard: {
				maxMemoryBytes: atCeiling.maxMemoryBytes,
				usedBytes: atCeiling.usedBytes,
				rssBytes: atCeiling.rssBytes,
				confirmed,
				parkedAtCeiling,
				reclaimed,
				settledAtCeiling: 1,
			},
			aofBytes: Number(
				/^aof_current_size:(\d+)/m.exec(await admin.info("persistence"))?.[1],
			),
		};
	} finally {
		await cleanup.disposeAsync();
	}
}

async function main() {
	try {
		await compose("up", "-d", "--wait", "--wait-timeout", "30");
		const address = await compose("port", "pressure", "6379");
		assert.match(address, /^127\.0\.0\.1:\d+$/);
		console.log(
			JSON.stringify(await parkingPressure(`redis://${address}`, password)),
		);
		console.log(JSON.stringify(await exercise(`redis://${address}`)));
		for (const small of ["primary", "replica"] as const) {
			await compose("--profile", "fleet", "down", "-v", "--remove-orphans");
			await compose(
				"--profile",
				"fleet",
				"up",
				"-d",
				"--wait",
				"--wait-timeout",
				"30",
			);
			const a = await compose("port", "pressure", "6379"),
				b = await compose("--profile", "fleet", "port", "replica", "6379");
			assert.match(a, /^127\.0\.0\.1:\d+$/);
			assert.match(b, /^127\.0\.0\.1:\d+$/);
			console.log(
				JSON.stringify(
					await fleetPressure(`redis://${a}`, `redis://${b}`, password, small, {
						failAclSave,
						restartReplica,
					}),
				),
			);
		}
	} finally {
		await compose("--profile", "fleet", "down", "-v", "--remove-orphans");
		process.removeListener("SIGINT", abort);
		process.removeListener("SIGTERM", abort);
	}
}
main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
