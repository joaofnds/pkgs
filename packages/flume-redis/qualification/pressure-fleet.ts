import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Topic, TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { createClient } from "redis";
import { parkingHashCommands, RedisAddresses } from "../src/redis-addresses";
import { RedisPressureConnection } from "../src/redis-pressure-connection";
import {
	RedisPressureEndpoint,
	RedisPressureOperator,
} from "../src/redis-pressure-operator";
import { RedisRetentionOperator } from "../src/redis-retention-operator";
import { RedisTopologyOperator } from "../src/redis-topology-operator";

import { parkingIncidentAfterPromotion } from "./parking-pressure";

async function until(check: () => Promise<boolean>) {
	const deadline = performance.now() + 12000;
	while (!(await check())) {
		if (performance.now() > deadline)
			throw new Error("replication qualification deadline");
		await sleep(30);
	}
}
function nextId(id: string) {
	const [ms, seq] = id.split("-");
	return `${ms}-${BigInt(seq) + 1n}`;
}

export async function fleetPressure(
	primaryUrl: string,
	replicaUrl: string,
	password: string,
	small: "primary" | "replica",
	faults: {
		failAclSave(save: () => Promise<unknown>): Promise<unknown>;
		restartReplica(): Promise<string>;
	},
) {
	const close = new AsyncDisposableStack();
	const directory = await mkdtemp(join(tmpdir(), "flume-pressure-fleet-"));
	close.defer(() => rm(directory, { recursive: true }));
	const users = ["orders-worker", "audit-worker", "parking-only"];
	const credential = crypto.randomUUID();
	async function connect(url: string, username?: string) {
		const client = createClient({
			url,
			username,
			password: username ? credential : password,
			RESP: 2,
			socket: { reconnectStrategy: false },
		});
		client.on("error", () => {});
		await client.connect();
		close.defer(async () => {
			if (client.isOpen) await client.close();
		});
		return client;
	}
	function session(runId: string, url: string) {
		return close.use(new RedisPressureConnection(runId, { url, password }));
	}
	try {
		const primary = await connect(primaryUrl),
			replica = await connect(replicaUrl);
		const size = (role: string) => (role === small ? 8 : 32) * 1024 * 1024;
		for (const [node, role] of [
			[primary, "primary"],
			[replica, "replica"],
		] as const)
			await node.configSet("maxmemory", String(size(role)));
		await replica.configSet("masterauth", password);
		await replica.sendCommand(["REPLICAOF", "pressure", "6379"]);
		await until(async () =>
			/master_link_status:up\r/.test(await replica.info("replication")),
		);
		const manifest = new TopologyManifest({
			generation: crypto.randomUUID(),
			topics: [
				{
					name: "orders",
					subscriptions: [{ name: "apply", startFrom: "beginning" }],
				},
				{
					name: "audit",
					subscriptions: [{ name: "archive", startFrom: "beginning" }],
				},
			],
		});
		const topic = manifest.partition(new Topic("orders"));
		const audit = manifest.partition(new Topic("audit"));
		const journal = DeploymentJournal.create(
			join(directory, "journal"),
			"pressure",
		);
		const registration = await new RedisTopologyOperator(
			journal,
			primary,
			manifest,
		).provision();
		const addresses = new RedisAddresses(manifest.generation),
			stream = addresses.stream(topic.topic),
			group = addresses.group(topic.subscriptions[0], "");
		const policies = [
			{
				principal: users[0],
				live: [topic.topic],
				parking: [topic.subscriptions[0].parking],
			},
			{
				principal: users[1],
				live: [audit.topic],
				parking: [audit.subscriptions[0].parking],
			},
			{
				principal: users[2],
				live: [],
				parking: [audit.subscriptions[0].parking],
			},
		];
		const installWriters = async (node: typeof primary) => {
			for (const policy of policies)
				await node.sendCommand([
					"ACL",
					"SETUSER",
					policy.principal,
					"reset",
					"on",
					`>${credential}`,
					addresses.aclPattern,
					"+get",
					"+type",
					"+xinfo|groups",
					"+xreadgroup",
					"+xack",
					"+ping",
					"+client|setinfo",
					`(+xadd ${[...policy.live, ...policy.parking].map((t) => `~${addresses.stream(t)}`).join(" ")})`,
				]);
			await node.sendCommand(["ACL", "SAVE"]);
		};
		for (const node of [primary, replica]) await installWriters(node);
		const endpoints: RedisPressureEndpoint[] = [];
		for (const [client, role] of [
			[primary, "primary"],
			[replica, "replica"],
		] as const) {
			const runId = /^run_id:([a-f0-9]{40})\r?$/m.exec(
				await client.info("server"),
			)?.[1];
			assert.ok(runId);
			endpoints.push({
				client: session(runId, role === "primary" ? primaryUrl : replicaUrl),
				role,
				runId,
				profile: {
					maxMemoryBytes: size(role),
					runtimeUsers: policies,
					adminUsers: ["default"],
				},
			});
		}
		assert.equal(await primary.wait(1, 5000), 1);
		const governor = new RedisPressureOperator(
			journal,
			manifest,
			registration,
			endpoints,
		);
		await assert.rejects(
			new RedisPressureOperator(journal, manifest, registration, [
				endpoints[0],
			]).inspect(),
		);
		await assert.rejects(
			new RedisPressureOperator(journal, manifest, registration, [
				endpoints[0],
				{ ...endpoints[1], client: session(endpoints[1].runId, primaryUrl) },
			]).inspect(),
		);
		// An enrolled writer may manage only its own decision hash. Inspection must
		// reject this selector before pressure can alter any principal's grants.
		const decisionKey = addresses.parkingState(audit.subscriptions[0].parking);
		await primary.sendCommand([
			"ACL",
			"SETUSER",
			users[0],
			`(${parkingHashCommands} ~${decisionKey})`,
		]);
		assert.equal(
			await primary.sendCommand([
				"ACL",
				"DRYRUN",
				users[0],
				"HSET",
				decisionKey,
				"probe",
				"probe",
			]),
			"OK",
		);
		await assert.rejects(governor.inspect());
		await assert.rejects(governor.sample(journal.status().revision));
		assert.equal(
			await primary.sendCommand([
				"ACL",
				"DRYRUN",
				users[1],
				"XADD",
				addresses.stream(audit.topic),
				"*",
				"payload",
				"probe",
			]),
			"OK",
		);
		await installWriters(primary);
		assert.notEqual(
			await primary.sendCommand([
				"ACL",
				"DRYRUN",
				users[0],
				"HSET",
				decisionKey,
				"probe",
				"probe",
			]),
			"OK",
		);
		const writer = await connect(primaryUrl, users[0]);
		const append = () =>
			writer.xAdd(stream, "*", { payload: Buffer.alloc(60 * 1024, 3) });
		const old = await append();
		await primary.xReadGroup(group, "effect", [{ key: stream, id: ">" }], {
			COUNT: 1,
		});
		await primary.xAck(stream, group, old);
		let evidence = nextId(old);
		const retention = new RedisRetentionOperator(
			journal,
			primary,
			manifest,
			registration,
			{ before: async () => evidence },
		);
		assert.equal(
			(await retention.trim(topic.topic, journal.status().revision)).removed,
			1,
		);
		const ballast = "qualification:disposable-ballast";
		await primary.set(ballast, Buffer.alloc(1536 * 1024));
		for (let count = 0; count < 100; count++) {
			await append();
			await primary.wait(1, 5000);
			if (
				count >= 5 &&
				(await governor.inspect()).some(
					(node) =>
						node.memory.usedBytes >= node.memory.thresholdBytes + 384 * 1024,
				)
			)
				break;
			assert.ok(count < 99);
		}
		await writer.close();
		const before = await governor.inspect();
		assert.deepEqual(
			before
				.filter((node) => node.memory.usedBytes >= node.memory.thresholdBytes)
				.map((node) => node.role),
			[small],
		);
		const online = await primary.sendCommand(["CLIENT", "LIST"]);
		assert.ok(users.every((user) => !String(online).includes(`user=${user} `)));
		const paused = await governor.sample(journal.status().revision);
		assert.ok(paused.every((node) => node.memory.state === "paused"));
		const commands = (s: string) => [
			"XADD",
			s,
			"NOMKSTREAM",
			"*",
			"payload",
			"reserved",
		];
		const dry = async (client: typeof primary, user: string, key: string) => {
			const reply = await client.sendCommand([
				"ACL",
				"DRYRUN",
				user,
				...commands(key),
			]);
			if (String(reply) !== "OK")
				throw new Error("native ACL refuses this write");
		};
		for (const node of [primary, replica]) {
			await node.sendCommand(["ACL", "LOAD"]);
			for (const user of users)
				for (const key of [stream, addresses.stream(audit.topic)])
					await assert.rejects(dry(node, user, key));
			await dry(
				node,
				users[2],
				addresses.stream(audit.subscriptions[0].parking),
			);
			for (const policy of policies) {
				const app = await connect(
					node === primary ? primaryUrl : replicaUrl,
					policy.principal,
				);
				try {
					for (const live of policy.live)
						await assert.rejects(
							app.xAdd(addresses.stream(live), "*", { payload: "refused" }),
							/NOPERM/,
						);
				} finally {
					await app.close();
				}
			}
		}
		await primary.del(ballast);
		await primary.wait(1, 5000);
		await until(async () =>
			(await governor.inspect()).every(
				(node) => node.memory.usedBytes < node.memory.thresholdBytes,
			),
		);
		await assert.rejects(governor.resume(journal.status().revision));
		assert.equal(journal.status().pending, undefined);
		const batch = await primary.xReadGroup(
			group,
			"effect",
			[{ key: stream, id: ">" }],
			{ COUNT: 16 },
		);
		assert.ok(batch && batch[0].messages.length > 1);
		const ids = batch[0].messages.map((m) => m.id);
		assert.equal(await primary.xAck(stream, group, ids), ids.length);
		const last = ids.at(-1);
		assert.ok(last);
		const earlier = ids.at(-2);
		assert.ok(earlier);
		evidence = nextId(earlier);
		const removed = (
			await retention.trim(topic.topic, journal.status().revision)
		).removed;
		assert.ok(removed > 0);
		assert.equal(
			(await retention.trim(topic.topic, journal.status().revision)).removed,
			0,
		);
		await primary.wait(1, 5000);
		// The replica applies its live selectors, then the real ACL SAVE fails to replace a directory.
		const nativeErrors: unknown[] = [];
		const failCount = small === "primary" ? 1 : 2;
		const faulted = endpoints.map((node) =>
			node.role === "primary"
				? node
				: {
						...node,
						client: {
							runId: node.runId,
							sendCommand: async (args: string[]) => {
								if (
									nativeErrors.length < failCount &&
									args[0] === "ACL" &&
									args[1] === "SAVE"
								) {
									try {
										return await faults.failAclSave(() =>
											node.client.sendCommand(args),
										);
									} catch (cause) {
										nativeErrors.push(cause);
										throw cause;
									}
								}
								return node.client.sendCommand(args);
							},
						},
					},
		);
		const attemptedRevision = journal.status().revision;
		const interrupted = new RedisPressureOperator(
			journal,
			manifest,
			registration,
			faulted,
		);
		const first = interrupted.resume(attemptedRevision);
		if (failCount === 1) {
			await assert.rejects(
				first,
				(cause) =>
					cause === nativeErrors[0] && nativeErrors[0] instanceof Error,
			);
		} else {
			await assert.rejects(
				first,
				(cause) =>
					cause instanceof AggregateError &&
					cause.cause === nativeErrors[0] &&
					cause.errors[1] === nativeErrors[1],
			);
			assert.equal(journal.status().pending?.kind, "redis.pressure");
			const recovered = new RedisPressureOperator(
				DeploymentJournal.open(join(directory, "journal"), "pressure"),
				manifest,
				registration,
				endpoints,
			);
			await assert.rejects(
				recovered.sample(attemptedRevision),
				(err) =>
					err instanceof Error && /fleet was paused/.test(String(err.cause)),
			);
		}
		assert.equal(nativeErrors.length, failCount);
		assert.equal(journal.status().pending, undefined);
		assert.equal(journal.status().revision, attemptedRevision + 1);
		for (const node of [primary, replica]) {
			await node.sendCommand(["ACL", "LOAD"]);
			await assert.rejects(dry(node, users[0], stream));
		}
		await assert.rejects(governor.resume(attemptedRevision));
		assert.ok(
			(await governor.sample(journal.status().revision)).every(
				(node) => node.memory.state === "paused",
			),
		);
		await assert.rejects(governor.resume(journal.status().revision));
		evidence = nextId(last);
		assert.equal(
			(await retention.trim(topic.topic, journal.status().revision)).removed,
			1,
		);
		await primary.wait(1, 5000);
		const reopened = await new RedisPressureOperator(
			DeploymentJournal.open(join(directory, "journal"), "pressure"),
			manifest,
			registration,
			endpoints,
		).resume(journal.status().revision);
		assert.ok(reopened.every((node) => node.memory.state === "open"));
		for (const node of [primary, replica]) {
			await node.sendCommand(["ACL", "LOAD"]);
			await dry(node, users[0], stream);
			await dry(node, users[1], addresses.stream(audit.topic));
			await assert.rejects(dry(node, users[1], stream));
			await assert.rejects(dry(node, users[2], stream));
			await assert.rejects(dry(node, users[0], addresses.stream(audit.topic)));
			await assert.rejects(dry(node, users[2], addresses.stream(audit.topic)));
		}
		// A Redis restart changes its run ID even at the same logical endpoint.
		if (small === "replica") {
			const restartedUrl = await faults.restartReplica();
			const restarted = await connect(restartedUrl);
			await restarted.configSet("maxmemory", String(size("replica")));
			await restarted.configSet("masterauth", password);
			await restarted.sendCommand(["REPLICAOF", "pressure", "6379"]);
			await until(async () =>
				/master_link_status:up\r/.test(await restarted.info("replication")),
			);
			await installWriters(restarted);
			const original = endpoints.find((node) => node.role === "replica");
			assert.ok(original);
			const runId = /^run_id:([a-f0-9]{40})\r?$/m.exec(
				await restarted.info("server"),
			)?.[1];
			assert.ok(runId && runId !== original.runId);
			const liveClient = endpoints.map((node) =>
				node === original
					? { ...node, client: session(original.runId, restartedUrl) }
					: node,
			);
			await assert.rejects(
				new RedisPressureOperator(
					journal,
					manifest,
					registration,
					liveClient,
				).inspect(),
				(err) =>
					err instanceof Error &&
					/physical pressure endpoint run ID/.test(String(err.cause)),
			);
			const updated = new RedisPressureOperator(
				journal,
				manifest,
				registration,
				liveClient.map((node) =>
					node.role === "replica"
						? { ...node, runId, client: session(runId, restartedUrl) }
						: node,
				),
			);
			assert.equal((await updated.inspect()).length, 2);
			const revision = journal.status().revision;
			for (const run of [
				() => updated.sample(revision),
				() => updated.resume(revision),
			])
				await assert.rejects(
					run(),
					(err) =>
						err instanceof Error &&
						/registered pressure inventory changed/.test(String(err.cause)),
				);
			assert.equal(journal.status().revision, revision);
		}
		const promotedIncident =
			small === "primary"
				? await parkingIncidentAfterPromotion(primaryUrl, replicaUrl, password)
				: undefined;
		const status = journal.status();
		return {
			promotedIncident,
			trigger: small,
			workersAtPause: 0,
			oldTrimRefused: true,
			replicaSaveFailureReportedAndPaused: true,
			...(small === "replica"
				? {
						restartedInventoryRefused: true,
						interruptedRollbackRecovered: true,
					}
				: {}),
			removed,
			journalRevision: status.revision,
			nodes: before.map((node) => ({
				role: node.role,
				usedBytes: node.memory.usedBytes,
				thresholdBytes: node.memory.thresholdBytes,
			})),
		};
	} finally {
		await close.disposeAsync();
	}
}
