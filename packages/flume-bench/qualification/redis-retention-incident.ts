import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { TopologyManifest } from "@joaofnds/flume";
import {
	DeploymentJournal,
	type PendingRetention,
	type RetentionRequestFence,
} from "@joaofnds/flume/operator";
import {
	RedisAddresses,
	type RedisTopologyReceipt,
} from "@joaofnds/flume-redis";
import {
	RedisRetentionOperator,
	RedisTopologyOperator,
} from "@joaofnds/flume-redis/operator";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { eventually, LocalBrokerLab } from "./local-broker-lab";
import {
	type Credentials,
	compose,
	Endpoints,
	endpoints,
} from "./redis-generation-domain";
import { HostEffects } from "./redis-generation-effects";

type Mode = "executed" | "queued";
const ids = ["1-0", "2-0", "3-0", "4-0"];
const cutoff = "3-0";

async function install(
	servers: Endpoints,
	addresses: RedisAddresses,
): Promise<Credentials> {
	const credentials = {
		username: `trim-${randomUUID()}`,
		password: randomUUID(),
	};
	for (const node of endpoints)
		await servers.run(node, async (c) => {
			await c.sendCommand([
				"ACL",
				"SETUSER",
				credentials.username,
				"reset",
				"on",
				`>${credentials.password}`,
				addresses.aclPattern,
				"+ping",
				"+client|setinfo",
				"+get",
				"+type",
				"+xinfo|groups",
				"+xpending",
				"+xrange",
				"+xlen",
				"+xtrim",
				"+watch",
				"+unwatch",
				"+multi",
				"+exec",
				"+info",
			]);
			await c.sendCommand(["ACL", "SAVE"]);
		});
	return credentials;
}

// A caller can time out while its TCP connection and the server's MULTI still exist.
async function deadline<T>(operation: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			operation,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("unconfirmed Redis response")),
					ms,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function pinMaintenance(
	servers: Endpoints,
	credentials: Credentials,
	registration: RedisTopologyReceipt,
	stream: string,
): Promise<RetentionRequestFence> {
	const identities = await Promise.all(
		endpoints.map(async (node) => ({
			node,
			volume: await servers.volumeId(node),
			process: await servers.runId(node),
		})),
	);
	const inventory = (command: PendingRetention) => ({
		endpoints,
		receipt: JSON.stringify({
			operation: command.operationId,
			authority: registration.authority,
			revision: registration.revision,
			stream,
			cutoff,
			principal: credentials.username,
			identities,
		}),
	});
	return {
		async inventory(command) {
			const intent = JSON.parse(command.intent);
			assert.equal(intent.generation, registration.generation);
			assert.equal(intent.revision, registration.revision);
			assert.equal(intent.cutoff, cutoff);
			assert.equal(command.authority, registration.authority);
			return inventory(command);
		},
		async retire(command, saved) {
			assert.equal(saved.receipt, inventory(command).receipt);
			for (const { node, volume, process } of identities) {
				assert.equal(await servers.volumeId(node), volume);
				await servers.run(node, async (c) => {
					await c.sendCommand(["ACL", "DELUSER", credentials.username]);
					await c.sendCommand(["ACL", "SAVE"]);
				});
				if ((await servers.runId(node)) === process) {
					await compose(
						servers.lab,
						servers.project,
						"restart",
						"-t",
						"1",
						node,
					);
					await servers.discover();
					await eventually(async () =>
						assert.notEqual(await servers.runId(node), process),
					);
				}
			}
			await servers.replication();
		},
		async verify(command, saved) {
			assert.equal(saved.receipt, inventory(command).receipt);
			for (const { node, volume, process } of identities) {
				assert.equal(await servers.volumeId(node), volume);
				assert.notEqual(await servers.runId(node), process);
				await servers.denied(node, credentials);
				assert.equal(
					await compose(
						servers.lab,
						servers.project,
						"exec",
						"-T",
						node,
						"awk",
						"-v",
						`name=${credentials.username}`,
						'$1=="user" && $2==name {n++} END {print n+0}',
						"/data/users.acl",
					),
					"0",
				);
			}
			return {
				endpoints,
				receipt: JSON.stringify({
					operation: command.operationId,
					retiredProcesses: identities.map((i) => i.process),
				}),
			};
		},
	};
}

async function incident(servers: Endpoints, root: string, mode: Mode) {
	const path = join(root, `incident-${mode}`);
	const journal = DeploymentJournal.create(path, mode);
	const manifest = new TopologyManifest({
		generation: `trim-${mode}`,
		topics: [
			{
				name: "jobs",
				subscriptions: [{ name: "worker", startFrom: "beginning" }],
			},
		],
	});
	const {
		topic,
		subscriptions: [member],
	} = manifest.topics[0];
	const addresses = new RedisAddresses(manifest.generation);
	const stream = addresses.stream(topic),
		group = addresses.group(member, "");
	const registration = await servers.run("primary", (c) =>
		new RedisTopologyOperator(journal, c, manifest).provision(),
	);
	const enrolledAt = journal.receipt(
		"redis.enroll",
		JSON.stringify([manifest.generation, member.parking.key()]),
	);
	assert.equal(enrolledAt, "0-0");
	const scope = JSON.stringify([registration.revision, group, enrolledAt]);
	const effects = new HostEffects(join(root, `${mode}-effects.sqlite`));
	using cleanup = new DisposableStack();
	cleanup.defer(() => effects.close());
	await servers.run("primary", async (c) => {
		for (const id of ids) {
			effects.issue(scope, id, `job:${id}`);
			await c.xAdd(stream, id, { job: `job:${id}` });
		}
		const delivered = await c.xReadGroup(
			group,
			"handler",
			{ key: stream, id: ">" },
			{ COUNT: 3 },
		);
		assert.deepEqual(
			delivered?.[0].messages.map((row) => row.id),
			ids.slice(0, 3),
		);
		for (const row of delivered[0].messages) {
			assert.equal(effects.commit(scope, row.id, row.message.job), 1);
			assert.equal(await c.xAck(stream, group, row.id), 1);
		}
	});
	const evidence = {
		before: async (input: {
			registration: typeof registration;
			enrolledAt: string;
		}) => {
			assert.deepEqual(input.registration, registration);
			assert.equal(input.enrolledAt, enrolledAt);
			effects.verifyCovered(scope, ids.slice(0, 2));
			return cutoff;
		},
	};
	const rows = async (expected: string[]) => {
		for (const node of endpoints)
			await eventually(() =>
				servers.run(node, async (c) => {
					assert.deepEqual(
						(await c.xRange(stream, "-", "+"))?.map((row) => [
							row.id,
							row.message.job,
						]),
						expected.map((id) => [id, `job:${id}`]),
					);
					const [info] = await c.xInfoGroups(stream);
					assert.equal(info.name, group);
					assert.equal(info.pending, 0);
					assert.equal(info["last-delivered-id"], "3-0");
					assert.deepEqual(
						await c.mGet([
							addresses.seal,
							addresses.routeKey(stream),
							addresses.specificationKey(group),
						]),
						[
							registration.revision,
							registration.revision,
							`${registration.revision}/${enrolledAt}`,
						],
					);
				}),
			);
	};
	await rows(ids);
	const credentials = await install(servers, addresses);
	const fence = await pinMaintenance(
		servers,
		credentials,
		registration,
		stream,
	);
	const replicaPeer = await servers.open("replica", credentials);
	cleanup.defer(() => {
		if (replicaPeer.isOpen) replicaPeer.destroy();
	});
	using proxy = await FaultProxy.start(
		servers.redis("primary", credentials).url,
	);
	const client = createClient({
		...servers.redis("primary", credentials),
		url: proxy.url,
		RESP: 2,
		disableOfflineQueue: true,
	});
	client.on("error", () => {});
	await client.connect();
	cleanup.defer(() => {
		if (client.isOpen) client.destroy();
	});
	const peerId = await servers.run("primary", async (c) => {
		const lines = (await c.sendCommand<string>(["CLIENT", "LIST"]))
			.split("\n")
			.filter((row) => row.includes(`user=${credentials.username} `));
		assert.equal(lines.length, 1);
		return lines[0].split(" ")[0];
	});
	const marker = "$4\r\nEXEC\r\n";
	const observed =
		mode === "executed"
			? proxy.dropRepliesAfter(marker)
			: proxy.stallOn(marker);
	let nativeExec: Promise<unknown> | undefined;
	// Split the SDK batch into the same native transaction's request/reply frames
	// so Redis itself confirms QUEUED before the proxy withholds only EXEC.
	const maintenance = {
		sendCommand: (args: string[]) => client.sendCommand(args),
		watch: (keys: string[]) => client.watch(keys),
		unwatch: () => deadline(client.unwatch(), 500),
		multi: () => {
			const commands: string[][] = [];
			return {
				addCommand: (args: string[]) => commands.push(args),
				exec: async () => {
					assert.deepEqual(commands, [
						["XTRIM", stream, "MINID", "=", cutoff, "ACKED"],
					]);
					assert.equal(await client.sendCommand(["MULTI"]), "OK");
					assert.equal(await client.sendCommand(commands[0]), "QUEUED");
					nativeExec = client.sendCommand(["EXEC"]);
					return deadline(nativeExec, 900);
				},
			};
		},
	};
	const revision = journal.status().revision;
	await Promise.all([
		deadline(observed, 5000),
		assert.rejects(
			new RedisRetentionOperator(
				journal,
				maintenance,
				manifest,
				registration,
				evidence,
			).trim(topic, revision, 2),
			/unconfirmed Redis response/,
		),
	]);
	assert.ok(nativeExec);
	const pending = journal.status().pending;
	assert.ok(pending);
	assert.equal(pending.kind, "redis.trim");
	assert.equal(
		pending.target,
		JSON.stringify([manifest.generation, topic.key()]),
	);
	const intent = JSON.parse(pending.intent);
	assert.equal(intent.authority, registration.authority);
	assert.equal(intent.revision, registration.revision);
	assert.equal(intent.cutoff, cutoff);
	assert.equal(intent.selected, 2);
	const retained = mode === "queued" ? ids : ids.slice(2);
	await rows(retained);
	// Observe the exact submitting connection still in MULTI only for queued EXEC.
	await servers.run("primary", async (c) => {
		const peer = (await c.sendCommand<string>(["CLIENT", "LIST"]))
			.split("\n")
			.find((row) => row.startsWith(`${peerId} `));
		assert.ok(peer);
		assert.match(peer, mode === "queued" ? / multi=1 / : / multi=-1 /);
	});
	effects.expire(scope, "1-0");
	await servers.run(
		"primary",
		async (c) => {
			const retry = new RedisRetentionOperator(
				journal,
				c,
				manifest,
				registration,
				evidence,
			);
			await assert.rejects(retry.trim(topic, revision, 1), /pending|conflict/i);
			await assert.rejects(retry.trim(topic, revision, 2), /absent or expired/);
		},
		credentials,
	);
	assert.deepEqual(journal.status().pending, pending);
	const reopen = () => DeploymentJournal.open(path, mode);
	await assert.rejects(
		reopen().retirePendingRetention(pending.operationId, {
			...fence,
			verify: async (cmd, saved) => ({
				...(await fence.verify(cmd, saved)),
				endpoints: ["primary"],
			}),
		}),
		/omitted an eligible endpoint/,
	);
	assert.deepEqual(reopen().status().pending, pending);
	const result = await reopen().retirePendingRetention(
		pending.operationId,
		fence,
	);
	assert.equal(result.outcome, "unknown");
	assert.equal(result.command.intent, pending.intent);
	assert.deepEqual(result.fence.endpoints, endpoints);
	assert.equal(reopen().receipt(pending.kind, pending.target), undefined);
	proxy.resume();
	await assert.rejects(deadline(nativeExec, 3000), /socket|closed/i);
	await assert.rejects(replicaPeer.ping(), /closed/i);
	await assert.rejects(
		client.sendCommand(["XTRIM", stream, "MAXLEN", "0"]),
		/closed/i,
	);
	await rows(retained);
	const fresh = await install(servers, addresses);
	const pinned = await servers.run(
		"primary",
		async (c) => {
			const owner = reopen();
			return new RedisRetentionOperator(owner, c, manifest, registration, {
				before: async () => undefined,
			}).trim(topic, owner.status().revision, 2);
		},
		fresh,
	);
	assert.deepEqual(pinned, { cutoff: null, state: "pinned", removed: 0 });
	await rows(retained);
	// The host can reissue an expired proof from its durable outbox and committed effect.
	// A subsequent command earns its own observed count.
	effects.refresh(scope, "1-0");
	const reproved = await servers.run(
		"primary",
		async (c) => {
			const owner = reopen();
			return new RedisRetentionOperator(
				owner,
				c,
				manifest,
				registration,
				evidence,
			).trim(topic, owner.status().revision, 2);
		},
		fresh,
	);
	assert.equal(reproved.removed, mode === "queued" ? 2 : 0);
	await rows(ids.slice(2));
	const historical = await reopen().retirePendingRetention(
		pending.operationId,
		fence,
	);
	assert.equal(historical.command.intent, pending.intent);
	assert.equal(historical.outcome, "unknown");
	return {
		mode,
		cutoff,
		stored: retained,
		retiredEndpoints: result.fence.endpoints,
		recordedOutcome: result.outcome,
		withoutCoverage: pinned,
		reproved,
	};
}

export async function qualifyRedisRetentionIncidents(root: string) {
	const lab = await LocalBrokerLab.local();
	console.log("Disposable Redis retention project", lab.project);
	try {
		await compose(
			lab,
			lab.project,
			"up",
			"-d",
			"--wait",
			"--wait-timeout",
			"30",
		);
		const servers = new Endpoints(lab);
		await servers.discover();
		await servers.replication();
		return [
			await incident(servers, root, "executed"),
			await incident(servers, root, "queued"),
		];
	} finally {
		await compose(lab, lab.project, "down", "--volumes", "--timeout", "2");
	}
}
