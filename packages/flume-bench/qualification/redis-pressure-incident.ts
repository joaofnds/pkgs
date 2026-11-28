import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeploymentJournal, GenerationCutover } from "@joaofnds/flume/operator";
import { RedisAddresses } from "@joaofnds/flume-redis";
import {
	type PendingRedisPressure,
	RedisPressureConnection,
	RedisPressureOperator,
	type RedisPressureRetirementFence,
	RedisRetentionOperator,
	RedisTopologyOperator,
	retirePendingRedisPressure,
} from "@joaofnds/flume-redis/operator";
import { RESP_TYPES } from "redis";
import { LocalBrokerLab } from "./local-broker-lab";
import {
	compose,
	type Endpoint,
	Endpoints,
	endpoints,
	type Generation,
	generationReclaim,
	manifestFor,
	type Position,
	physical,
	RedisGenerationDomain,
	storedJobs,
} from "./redis-generation-domain";
import { HostEffects, type StoredJob } from "./redis-generation-effects";
import { activationKey } from "./redis-generation-witness";
import { jobFrame, readJobFrame } from "./redis-job-frame";

const ceiling = 64 * 1024 * 1024,
	deployment = "pressure-incident";
const digest = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
interface Controller {
	generation: Generation;
	journal: string;
	receipt: Position["receipt"];
	endpoints: { name: Endpoint; runId: string; url: string }[];
	admin: { username: string; password: string };
	runtime: string;
}
function governor(
	data: Controller,
	retire: AsyncDisposableStack,
	crash = false,
) {
	const journal = DeploymentJournal.open(data.journal, deployment),
		manifest = manifestFor(data.generation);
	return new RedisPressureOperator(
		journal,
		manifest,
		data.receipt,
		data.endpoints.map(({ name, runId, url }) => {
			const connection = retire.use(
				new RedisPressureConnection(runId, { url, ...data.admin }),
			);
			return {
				runId,
				role: name,
				profile: {
					maxMemoryBytes: ceiling,
					runtimeUsers: [data.runtime],
					adminUsers: ["default", "infrastructure", data.admin.username],
				},
				client: {
					runId,
					async sendCommand(args: string[]) {
						const reply = await connection.sendCommand(args);
						if (
							crash &&
							name === "primary" &&
							args[0] === "ACL" &&
							args[1] === "SAVE"
						)
							process.exit(73);
						return reply;
					},
				},
			};
		}),
		generationReclaim,
	);
}
async function die(file: string) {
	const data: Controller = JSON.parse(await readFile(file, "utf8"));
	await using owned = new AsyncDisposableStack();
	const journal = DeploymentJournal.open(data.journal, deployment);
	await governor(data, owned, true).resume(journal.status().revision);
	throw new Error("pressure controller survived interruption");
}

// The generation host keeps the original native frame after authorized retention. Reconciliation
// still checks exact envelope bytes, the outbox, current effects, and unexpired position receipts.
class ArchivedEffects extends HostEffects {
	private archive?: {
		path: string;
		checksum: string;
		scope: string;
		trimReceipt: () => string | undefined;
	};

	useArchive(
		path: string,
		checksum: string,
		scope: string,
		trimReceipt: () => string | undefined,
	) {
		this.archive = { path, checksum, scope, trimReceipt };
	}
	override classify(
		scope: string,
		stored: ReadonlyMap<string, StoredJob>,
		pending: string[],
		unread: string[],
	) {
		const archive = this.archive;
		if (!archive || archive.scope !== scope || stored.has("1-0"))
			return super.classify(scope, stored, pending, unread);
		const raw = archive.trimReceipt();
		assert.ok(raw);
		const receipt = JSON.parse(raw);
		assert.equal(receipt.state, "settled");
		assert.equal(receipt.removed, 1);
		assert.equal(receipt.cutoff, "1-1");
		const row = JSON.parse(readFileSync(archive.path, "utf8"));
		assert.equal(digest(row), archive.checksum);
		assert.equal(row.scope, scope);
		assert.equal(row.id, "1-0");
		const retained = new Map(stored);
		retained.set(row.id, {
			job: row.job,
			body: Buffer.from(row.body, "base64"),
		});
		return super.classify(scope, retained, pending, unread);
	}
}

// Management discovers all processes through the container host and queries Redis inside each
// container. The pressure controller only knows its configured network destinations.
async function managedProcesses(lab: LocalBrokerLab) {
	const ids = (
		await lab.docker(
			"ps",
			"--all",
			"--quiet",
			"--no-trunc",
			"--filter",
			`label=com.docker.compose.project=${lab.project}`,
		)
	)
		.split("\n")
		.filter(Boolean);
	assert.equal(ids.length, 2);
	const processes = await Promise.all(
		ids.map(async (container) => {
			const format =
				'{{index .Config.Labels "com.docker.compose.service"}}|{{.State.Running}}|{{.State.StartedAt}}|{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}';
			const [service, running, startedAt, volume] = (
				await lab.docker("inspect", "--format", format, container)
			).split("|");
			assert.ok(service === "primary" || service === "replica");
			assert.equal(running, "true");
			assert.ok(startedAt && volume);
			const server = await lab.docker(
				"exec",
				container,
				"sh",
				"-ec",
				'REDISCLI_AUTH="$FLUME_LAB_PASSWORD" redis-cli --raw --user infrastructure INFO server',
			);
			const runId = /^run_id:([a-f0-9]{40})\r?$/m.exec(server)?.[1];
			assert.ok(runId);
			return {
				service: service as Endpoint,
				container,
				startedAt,
				volume,
				runId,
			};
		}),
	);
	assert.deepEqual(processes.map((p) => p.service).sort(), [...endpoints]);
	return processes.sort((a, b) => a.service.localeCompare(b.service));
}

async function run() {
	const lab = await LocalBrokerLab.local(),
		root = await mkdtemp(join(tmpdir(), "flume-pressure-incident-"));
	console.log("Disposable Redis pressure incident project", lab.project, root);
	await using owned = new AsyncDisposableStack();
	owned.defer(() => rm(root, { recursive: true, force: true }));
	owned.defer(() =>
		compose(lab, lab.project, "down", "--volumes", "--timeout", "2").then(
			() => {},
		),
	);
	await compose(lab, lab.project, "up", "-d", "--wait", "--wait-timeout", "30");
	const servers = new Endpoints(lab);
	await servers.discover();
	await servers.replication();
	const path = join(root, "journal"),
		journal = DeploymentJournal.create(path, deployment);
	const fresh = () => DeploymentJournal.open(path, deployment);
	const provide = (g: "blue" | "green") =>
		servers.run("primary", async (client) => {
			const manifest = manifestFor(g),
				operator = new RedisTopologyOperator(
					journal,
					client,
					manifest,
					generationReclaim,
				);
			return physical(
				manifest,
				await operator.provisionRoutes(),
				await operator.enroll(manifest.topics[0].subscriptions[0]),
			);
		});
	const blue = await provide("blue"),
		green = await provide("green");
	const effects = new ArchivedEffects(join(root, "effects.sqlite"));
	owned.defer(() => effects.close());
	const volumes = {
		primary: await servers.volumeId("primary"),
		replica: await servers.volumeId("replica"),
	};
	const domain = new RedisGenerationDomain(
		servers,
		effects,
		{ blue, green },
		volumes,
	);
	await domain.witness.initialize(journal.status().authority);
	const cutover = () => new GenerationCutover(fresh(), domain);
	await cutover().activate({
		from: null,
		to: "blue",
		expectedRevision: journal.status().revision,
	});
	const manifest = manifestFor("blue"),
		member = manifest.topics[0].subscriptions[0],
		addresses = new RedisAddresses("blue"),
		parking = addresses.stream(member.parking);
	const discoverCandidates = () =>
		Promise.all(
			endpoints.map(async (name) => ({
				name,
				runId: await servers.runId(name),
				url: servers.redis(name, servers.infra).url,
			})),
		);
	const original = await discoverCandidates();
	const data: Controller = {
		generation: "blue",
		journal: path,
		receipt: blue.receipt,
		endpoints: original,
		admin: servers.identities.blue.admin,
		runtime: servers.identities.blue.runtime.username,
	};
	const management = join(root, "management.json");
	// External deployment inventory is captured when Blue is actually admitted, outside Redis and the pressure journal.
	await writeFile(
		management,
		JSON.stringify({
			authority: blue.receipt.authority,
			generation: "blue",
			project: lab.project,
			processes: await managedProcesses(lab),
			volumes,
			active: (await domain.witness.observe(blue.receipt.authority)).active,
		}),
		{ mode: 0o600, flag: "wx" },
	);
	const verifyCapacity = async () => {
		for (const node of endpoints)
			await servers.run(node, async (c) => {
				const limits = await c.configGet(["maxmemory", "maxmemory-policy"]);
				assert.equal(limits.maxmemory, String(ceiling));
				assert.equal(limits["maxmemory-policy"], "noeviction");
			});
	};
	const setPressureAccess = async (
		generation: Generation,
		position: Position,
	) => {
		const identity = servers.identities[generation],
			keys = new RedisAddresses(generation);
		const destination =
			manifestFor(generation).topics[0].subscriptions[0].parking;
		for (const node of endpoints)
			await servers.run(node, async (c) => {
				await c.sendCommand([
					"ACL",
					"SETUSER",
					identity.admin.username,
					`~${position.stream}`,
					keys.aclPattern,
					"+get",
					"+info",
					"+config|get",
					"+client|info",
					"+acl|users",
					"+acl|getuser",
					"+acl|whoami",
					"+acl|setuser",
					"+acl|save",
					"+acl|dryrun",
				]);
				await c.sendCommand([
					"ACL",
					"SETUSER",
					identity.runtime.username,
					"reset",
					"on",
					`>${identity.runtime.password}`,
					keys.aclPattern,
					"+ping",
					"+get",
					"+type",
					"+xinfo|groups",
					"+xinfo|stream",
					"+xreadgroup",
					"+xack",
					"+xclaim",
					"+xautoclaim",
					"+xpending",
					"+time",
					"+xrange",
					"+watch",
					"+unwatch",
					"+multi",
					"+exec",
					"+acl|whoami",
					`(+hget +hmget +hset +hdel +hsetnx ~${position.parkingState})`,
					`(+get +set +del ~${position.parkingState}:attempt ~${position.parkingState}:slot:*)`,
					`(+xadd ~${position.stream} ~${keys.stream(destination)})`,
				]);
				await c.sendCommand(["ACL", "SAVE"]);
			});
	};
	await verifyCapacity();
	await setPressureAccess("blue", blue);
	const gov = governor(data, owned);
	const body = jobFrame("paid");
	effects.issue(blue.scope, "1-0", "paid", body);
	await servers.run("primary", async (c) => {
		await c.xAdd(blue.stream, "1-0", { payload: body });
		await c.xReadGroup(blue.group, "worker", [{ key: blue.stream, id: ">" }]);
		effects.commit(blue.scope, "1-0", "paid", body);
		assert.equal(await c.xAck(blue.stream, blue.group, "1-0"), 1);
	});
	await servers.replication();
	const contents = await Promise.all(
		endpoints.map((node) =>
			servers.run(node, (c) => storedJobs(c, blue.stream)),
		),
	);
	assert.deepEqual(contents[0], contents[1]);
	assert.equal(contents[0].length, 1);
	const [[id, archived]] = contents[0];
	assert.equal(id, "1-0");
	assert.equal(archived.job, "paid");
	assert.deepEqual(archived.body, body);
	const row = {
		scope: blue.scope,
		id,
		job: archived.job,
		body: archived.body.toString("base64"),
	};
	const archive = join(root, "settled-native-frame.json");
	await writeFile(archive, JSON.stringify(row), { mode: 0o600, flag: "wx" });
	const archiveChecksum = digest(row);
	// A partially closed native ACL causes sample() to pause and save both endpoints.
	await servers.run("replica", (c) =>
		c.sendCommand([
			"ACL",
			"SETUSER",
			data.runtime,
			"clearselectors",
			`(+xadd ~${parking})`,
		]),
	);
	assert.ok(
		(await gov.sample(journal.status().revision)).every(
			(x) => x.memory.state === "paused",
		),
	);
	await servers.run("primary", async (c) => {
		const retention = new RedisRetentionOperator(
			journal,
			c,
			manifest,
			blue.receipt,
			{
				before: async (input) => {
					assert.deepEqual(input.registration, blue.receipt);
					assert.equal(input.member.parking.key(), member.parking.key());
					assert.equal(input.enrolledAt, blue.frontier);
					effects.verifyCovered(blue.scope, [id]);
					return "1-1";
				},
			},
			generationReclaim,
		);
		assert.equal(
			(await retention.trim(member.topic, journal.status().revision)).removed,
			1,
		);
	});
	const target = JSON.stringify(["blue", member.topic.key()]);
	effects.useArchive(archive, archiveChecksum, blue.scope, () =>
		fresh().receipt("redis.trim", target),
	);
	const config = join(root, "controller.json");
	await writeFile(config, JSON.stringify(data), { mode: 0o600, flag: "wx" });
	const child = spawn(
		process.execPath,
		[
			join(process.cwd(), "qualification", "redis-pressure-incident.ts"),
			"--die",
			config,
		],
		{
			stdio: ["ignore", "inherit", "inherit"],
			timeout: 30_000,
		},
	);
	const [code] = await once(child, "exit");
	assert.equal(code, 73);
	const pending = fresh().status().pending;
	assert.ok(pending && pending.kind === "redis.pressure");
	assert.equal(JSON.parse(pending.intent).action, "resume");
	const changeGeneration = () =>
		cutover().activate({
			from: "blue",
			to: "green",
			expectedRevision: fresh().status().revision,
		});
	await assert.rejects(changeGeneration(), /pending/);
	await compose(lab, lab.project, "restart", "-t", "1", "replica");
	await servers.discover();
	await servers.replication();
	await verifyCapacity();
	assert.notEqual(
		await servers.runId("replica"),
		original.find((x) => x.name === "replica")?.runId,
	);
	const held = await servers.open("primary", data.admin);
	owned.defer(async () => {
		if (held.isOpen) await held.close();
	});
	assert.equal(await held.sendCommand(["MULTI"]), "OK");
	assert.equal(
		await held.sendCommand(["ACL", "SETUSER", data.runtime, "on"]),
		"QUEUED",
	);

	const record = async (name: string, value: unknown) => {
		const reference = digest(value),
			file = join(root, `${name}-${reference}.json`);
		await writeFile(file, JSON.stringify(value), { mode: 0o600 });
		return reference;
	};
	const currentIds = async (
		resolve: (name: Endpoint) => Promise<string> = (name) =>
			servers.runId(name),
	) => {
		const eligibleRunIds = (await Promise.all(endpoints.map(resolve))).sort();
		const runIds = [
			...new Set([...original.map((node) => node.runId), ...eligibleRunIds]),
		].sort();
		return { eligibleRunIds, runIds };
	};
	const originalReplica = original.find((node) => node.name === "replica");
	assert.ok(originalReplica);
	const rawHead = async () => {
		const rows = await Promise.all(
			endpoints.map((node) => servers.run(node, (c) => c.get(activationKey))),
		);
		assert.ok(rows[0]);
		assert.equal(rows[1], rows[0]);
		return JSON.parse(rows[0]);
	};
	type Head = Awaited<ReturnType<typeof rawHead>>;
	const update = async (work: (head: Head) => Head) => {
		await servers.run("primary", async (c) => {
			await c.watch(activationKey);
			const raw = await c.get(activationKey);
			assert.ok(raw);
			assert.deepEqual(
				await c
					.multi()
					.set(activationKey, JSON.stringify(work(JSON.parse(raw))))
					.exec(),
				["OK"],
			);
			assert.deepEqual(
				await c.sendCommand(["WAITAOF", "1", "1", "5000"]),
				[1, 1],
			);
		});
	};
	const managementObservation = async (command: PendingRedisPressure) => {
		const admitted = JSON.parse(await readFile(management, "utf8")) as {
			authority: string;
			generation: string;
			project: string;
			volumes: typeof volumes;
			active: unknown;
			processes: Awaited<ReturnType<typeof managedProcesses>>;
		};
		const processes = await managedProcesses(lab);
		assert.equal(admitted.project, lab.project);
		const originals = admitted.processes.map((p) => p.runId).sort();
		assert.deepEqual(originals, command.originalRunIds);
		for (const process of processes) {
			const prior = admitted.processes.find(
				(p) => p.service === process.service,
			);
			assert.ok(prior);
			assert.equal(process.volume, prior.volume);
			assert.equal(
				await servers.volumeId(process.service),
				admitted.volumes[process.service],
			);
			if (process.runId !== prior.runId)
				assert.ok(
					process.container !== prior.container ||
						process.startedAt !== prior.startedAt,
				);
		}
		const eligibleRunIds = processes.map((p) => p.runId).sort();
		const runIds = [...new Set([...originals, ...eligibleRunIds])].sort();
		return { admitted, processes, eligibleRunIds, runIds };
	};
	const witnessed = async (command: PendingRedisPressure) => {
		const native = await managementObservation(command);
		const head = await rawHead();
		assert.equal(head.authority, native.admitted.authority);
		assert.equal(head.active.to, native.admitted.generation);
		assert.deepEqual(head.active, native.admitted.active);
		return {
			authority: head.authority,
			generation: head.active.to,
			runIds: native.runIds,
			eligibleRunIds: native.eligibleRunIds,
			reference: await record("witness", { head, native }),
			held:
				head.pending === null
					? null
					: {
							operationId: head.pending.operationId,
							inventoryReference: head.pending.inventory,
							reservation: head.pending.attempt,
						},
		};
	};
	let retireWrites = 0;
	const provider: RedisPressureRetirementFence = {
		inventory: async (command) => {
			const ids = await currentIds();
			return {
				runIds: ids.runIds,
				reference: await record("inventory", {
					operation: command.operationId,
					...ids,
					volumes,
				}),
			};
		},
		witness: witnessed,
		async reserve(command, inventory, prior) {
			if (prior.held) return prior.held.reservation;
			const token = randomUUID();
			const native = await managementObservation(command);
			assert.deepEqual(native.runIds, inventory.runIds);
			assert.deepEqual(native.eligibleRunIds, prior.eligibleRunIds);
			await update((head) => {
				assert.equal(digest({ head, native }), prior.reference);
				assert.equal(head.authority, prior.authority);
				assert.equal(head.active.to, prior.generation);
				assert.equal(head.pending, null);
				const frozen = {
					...head,
					pending: {
						operationId: command.operationId,
						from: "blue",
						to: "blue",
						attempt: token,
						inventory: inventory.reference,
					},
				};
				return frozen;
			});
			return token;
		},
		async retire(command, inventory, reservation) {
			for (const node of endpoints)
				await servers.run(node, async (c) => {
					await c.watch(activationKey);
					const raw = await c.get(activationKey);
					assert.ok(raw);
					const h = JSON.parse(raw);
					assert.equal(h.pending?.operationId, command.operationId);
					assert.equal(h.pending.attempt, reservation);
					assert.equal(h.pending.inventory, inventory.reference);
					const tx = c.multi();
					tx.addCommand(["ACL", "DELUSER", data.admin.username, data.runtime]);
					tx.addCommand(["ACL", "SAVE"]);
					const result = await tx.exec();
					assert.equal(result[1], "OK");
					retireWrites++;
				});
		},
		async verify(command, inventory, reservation) {
			for (const node of endpoints) {
				await servers.verifySavedRevocation(node, "blue");
				await servers.verifySavedRevocation(node, "green");
				for (const g of ["blue", "green"] as const)
					for (const cred of Object.values(servers.identities[g]))
						await servers.denied(node, cred);
				await servers.run(node, async (c) => {
					const clients = String(await c.sendCommand(["CLIENT", "LIST"]));
					for (const name of [data.admin.username, data.runtime])
						assert.ok(
							!clients
								.split("\n")
								.some((line) => line.includes(` user=${name} `)),
						);
				});
			}
			const metadata = {
				operationId: command.operationId,
				reservation,
				runIds: inventory.runIds,
				volumes,
			};
			return {
				...metadata,
				ingress: await record("closed", metadata),
				commands: await record("retired", {
					...metadata,
					oldReplica: originalReplica.runId,
					newReplica: await servers.runId("replica"),
				}),
			};
		},
	};
	const retire = (port: RedisPressureRetirementFence) =>
		retirePendingRedisPressure(
			fresh(),
			manifest,
			blue.receipt,
			pending.operationId,
			port,
			generationReclaim,
		);
	let nextEntry = 2;
	const stillOpen = async () => {
		const pos = `${nextEntry++}-0`;
		const job = `preserved-${pos}`;
		const frame = jobFrame(job);
		effects.issue(blue.scope, pos, job, frame);
		await servers.run(
			"primary",
			async (client) => {
				assert.equal(
					await client.xAdd(blue.stream, pos, { payload: frame }),
					pos,
				);
				await client.xReadGroup(blue.group, "worker", [
					{ key: blue.stream, id: ">" },
				]);
				effects.commit(blue.scope, pos, job, frame);
				assert.equal(await client.xAck(blue.stream, blue.group, pos), 1);
			},
			servers.identities.blue.runtime,
		);
		assert.equal(
			await servers.run("primary", (c) =>
				c.sendCommand([
					"ACL",
					"DRYRUN",
					data.runtime,
					"XADD",
					blue.stream,
					"*",
					"payload",
					"witness",
				]),
			),
			"OK",
		);
		assert.equal(
			await servers.run("primary", (c) => c.ping(), data.admin),
			"PONG",
		);
		assert.equal(retireWrites, 0);
	};
	await assert.rejects(
		retire({
			...provider,
			witness: async (cmd, sig) => ({
				...(await provider.witness(cmd, sig)),
				generation: "green",
			}),
		}),
	);
	await stillOpen();
	await assert.rejects(changeGeneration(), /pending/);
	await assert.rejects(
		retire({
			...provider,
			// Both configured destinations resolve to the same real node. The external host
			// still enumerates the replacement replica independently.
			inventory: async () => ({
				...(await currentIds(() => servers.runId("primary"))),
				reference: "misdirected-replica",
			}),
		}),
	);
	await stillOpen();
	await assert.rejects(
		retire({
			...provider,
			verify: async (...args) => ({
				...(await provider.verify(...args)),
				operationId: "prior-operation",
			}),
		}),
	);
	assert.equal(fresh().status().pending?.operationId, pending.operationId);
	await assert.rejects(changeGeneration(), /pending/);
	await assert.rejects(held.sendCommand(["EXEC"]));
	await assert.rejects(gov.sample(pending.expectedRevision));
	const retired = await retire(provider);
	assert.equal(retired.outcome, "unknown");
	assert.equal(retired.command.action, "resume");
	assert.equal(retired.inventory.runIds.length, 3);
	const writes = retireWrites;
	assert.deepEqual(await retire(provider), retired);
	assert.equal(writes, retireWrites);
	await assert.rejects(gov.resume(pending.expectedRevision));
	// Transfer the independently persisted hold to the exact standard cutover, after the journal proves retirement.
	const reserve = domain.reserve.bind(domain);
	domain.reserve = async (intent, attempt) => {
		assert.equal(intent.from, "blue");
		assert.equal(intent.to, "green");
		const recorded = fresh().receipt("redis.pressure", "blue");
		assert.ok(recorded);
		const saved = JSON.parse(recorded);
		assert.equal(saved.retirement.command.operationId, pending.operationId);
		if ((await rawHead()).pending?.operationId === pending.operationId)
			await update((head) => {
				assert.equal(head.authority, intent.authority);
				assert.equal(head.active.to, intent.from);
				assert.equal(head.pending.operationId, pending.operationId);
				assert.equal(head.pending.attempt, retired.fence.reservation);
				return {
					...head,
					pending: {
						operationId: intent.operationId,
						from: intent.from,
						to: intent.to,
						attempt,
					},
				};
			});
		return reserve(intent, attempt);
	};
	// Only the infrastructure owner holds the staging password used by native admission probes.
	// Neither direct application endpoint accepts the actual worker's fresh password until the fleet is sampled.
	const stagedGreen = { ...servers.identities.green.runtime };
	const greenWorker = {
		username: stagedGreen.username,
		password: randomUUID(),
	};
	const admit = domain.admit.bind(domain);
	domain.admit = async (intent) => {
		assert.equal(intent.to, "green");
		const active = await domain.witness.observe(intent.authority);
		assert.equal(active.pending?.operationId, intent.operationId);
		for (const node of endpoints)
			for (const generation of ["blue", "green"] as const)
				for (const credential of Object.values(servers.identities[generation]))
					await servers.denied(node, credential);
		await verifyCapacity();
		await admit(intent);
		await setPressureAccess("green", green);
	};
	assert.equal((await changeGeneration()).generation, "green");
	const greenGov = governor(
		{
			generation: "green",
			journal: path,
			receipt: green.receipt,
			endpoints: await discoverCandidates(),
			admin: servers.identities.green.admin,
			runtime: servers.identities.green.runtime.username,
		},
		owned,
	);
	for (const node of endpoints) await servers.denied(node, greenWorker);
	const healthy = await greenGov.sample(fresh().status().revision);
	assert.equal(healthy.length, 2);
	assert.ok(
		healthy.every(
			(node) =>
				node.memory.state === "open" &&
				node.memory.maxMemoryBytes === ceiling &&
				node.memory.usedBytes < node.memory.thresholdBytes,
		),
	);
	for (const node of endpoints) await servers.denied(node, greenWorker);
	for (const node of endpoints) {
		await servers.run(node, async (client) => {
			assert.equal(
				await client.sendCommand([
					"ACL",
					"SETUSER",
					greenWorker.username,
					"resetpass",
					`>${greenWorker.password}`,
				]),
				"OK",
			);
			assert.equal(await client.sendCommand(["ACL", "SAVE"]), "OK");
		});
		await servers.denied(node, stagedGreen);
		assert.equal(
			await servers.run(node, (client) => client.ping(), greenWorker),
			"PONG",
		);
	}
	servers.identities.green.runtime = greenWorker;
	const after = await domain.witness.observe(blue.receipt.authority);
	assert.equal(after.active?.to, "green");
	assert.equal(after.pending, null);
	const pos = "1-0",
		job = `green-${randomUUID()}`,
		greenFrame = jobFrame(job);
	effects.issue(green.scope, pos, job, greenFrame);
	await servers.run(
		"primary",
		async (c) => {
			assert.equal(
				await c.xAdd(green.stream, pos, { payload: greenFrame }),
				pos,
			);
			const read = await c
				.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
				.xReadGroup(
					green.group,
					"green-worker",
					[{ key: green.stream, id: ">" }],
					{ COUNT: 1 },
				);
			assert.ok(read && read.length === 1 && read[0].messages.length === 1);
			const delivery = read[0].messages[0];
			assert.equal(String(delivery.id), pos);
			const entry = (
				await c.xPendingRange(green.stream, green.group, pos, pos, 1)
			)[0];
			assert.equal(entry.id, pos);
			assert.equal(entry.consumer, "green-worker");
			assert.equal(
				effects.commit(
					green.scope,
					String(delivery.id),
					readJobFrame(delivery.message.payload).job,
					Buffer.from(delivery.message.payload),
				),
				1,
			);
			assert.equal(await c.xAck(green.stream, green.group, pos), 1);
		},
		servers.identities.green.runtime,
	);
	const settled = async () => {
		await servers.replication();
		const samples = await Promise.all(
			endpoints.map((node) =>
				servers.run(node, async (c) => {
					const capture = async (position: Position) => {
						const rows = await storedJobs(c, position.stream);
						const group = (await c.xInfoGroups(position.stream)).find(
							(g) => g.name === position.group,
						);
						assert.ok(group);
						assert.equal(group.pending, 0);
						assert.equal(group.lag, 0);
						const observed = effects.classify(
							position.scope,
							new Map(rows),
							[],
							[],
						);
						assert.equal(observed.status, "complete");
						effects.verifyCovered(position.scope, observed.covered);
						return {
							group: group.name,
							cursor: group["last-delivered-id"],
							rows,
							observed,
						};
					};
					return { blue: await capture(blue), green: await capture(green) };
				}),
			),
		);
		assert.deepEqual(samples[0], samples[1]);
		assert.equal(samples[0].green.cursor, pos);
		assert.deepEqual(samples[0].green.rows, [[pos, { job, body: greenFrame }]]);
		assert.deepEqual(samples[0].green.observed.covered, [pos]);
		return samples[0];
	};
	const beforeDelay = await settled();
	await assert.rejects(
		provider.retire(
			retired.command,
			retired.inventory,
			retired.fence.reservation,
		),
	);
	assert.equal(retireWrites, writes);
	assert.deepEqual(await retire(provider), retired);
	assert.deepEqual(await settled(), beforeDelay);
	for (const node of endpoints) {
		await servers.verifySavedRevocation(node, "blue");
		for (const credential of Object.values(servers.identities.blue))
			await servers.denied(node, credential);
	}
	const resolveRecord = async (name: string, reference: string) => {
		const value = JSON.parse(
			await readFile(join(root, `${name}-${reference}.json`), "utf8"),
		);
		assert.equal(digest(value), reference);
		return value;
	};
	const inventoryRecord = await resolveRecord(
		"inventory",
		retired.inventory.reference,
	);
	assert.deepEqual(inventoryRecord.runIds, retired.inventory.runIds);
	assert.equal(inventoryRecord.operation, retired.command.operationId);
	for (const [file, reference] of [
		["closed", retired.fence.ingress],
		["retired", retired.fence.commands],
	]) {
		const event = await resolveRecord(file, reference);
		assert.equal(event.operationId, retired.command.operationId);
		assert.equal(event.reservation, retired.fence.reservation);
		assert.deepEqual(event.runIds, retired.inventory.runIds);
	}
	const history = await resolveRecord("witness", retired.witness.reference);
	assert.equal(history.head.active.to, "blue");
	assert.equal(history.head.pending.attempt, retired.fence.reservation);
	assert.equal(history.head.pending.operationId, retired.command.operationId);
	assert.equal(history.head.pending.inventory, retired.inventory.reference);
	assert.deepEqual(
		history.native.eligibleRunIds,
		retired.witness.eligibleRunIds,
	);
	assert.deepEqual(history.native.runIds, retired.inventory.runIds);
	console.log(
		JSON.stringify({
			controllerExit: code,
			originalAction: "resume",
			outcome: retired.outcome,
			coveredRunIds: retired.inventory.runIds.length,
			wrongWitnessPreservedIngress: true,
			incompleteInventoryRecovered: true,
			staleFenceRefused: true,
			delayedAdminRefused: true,
			settledSuccessorJobs: beforeDelay.green.observed.covered.length,
			resolvedEvidenceReferences: 4,
			workerIngressHeldThroughSample: true,
			greenMaxMemoryBytes: healthy.map((node) => node.memory.maxMemoryBytes),
			successor: after.active?.to,
		}),
	);
}

const main = process.argv[2] === "--die" ? die(process.argv[3]) : run();
main.catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
