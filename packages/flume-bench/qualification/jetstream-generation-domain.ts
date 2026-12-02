import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DeliveryAdmission, TopologyManifest } from "@joaofnds/flume";
import type {
	GenerationChange,
	GenerationDomain,
	GenerationFence,
	GenerationIntent,
} from "@joaofnds/flume/operator";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import {
	addressFor,
	NatsRegistration,
	NatsStreamsBroker,
	NatsTopology,
	natsReplayAddress,
} from "@joaofnds/flume-nats";
import { NatsTopologyOperator } from "@joaofnds/flume-nats/operator";
import { JetStreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { JetStreamGenerationWitness } from "./jetstream-generation-witness";
import { eventually, LocalBrokerLab } from "./local-broker-lab";

export const nodes = ["nats-a", "nats-b", "nats-c"] as const;
type NodeName = (typeof nodes)[number];

const profile = { liveBytes: 1024 ** 2, parkingBytes: 1024 ** 2 };
const serverConfig = "/etc/nats/generation.conf";
const monitoring = "127.0.0.1:8222";
const restartSeconds = 45;
const everyStreamAndConsumerCurrent = {
	test: [
		"CMD",
		"wget",
		"-q",
		"-O",
		"/dev/null",
		`http://${monitoring}/healthz`,
	],
	start_period: `${restartSeconds}s`,
	start_interval: "250ms",
};
function jobsManifest(generation: string) {
	return new TopologyManifest({
		generation,
		topics: [
			{
				name: "jobs",
				subscriptions: [{ name: "worker", startFrom: "beginning" }],
			},
		],
	});
}

export class LocalJetStreamGeneration implements GenerationDomain {
	readonly endpoints = nodes;
	readonly ports = new Map<string, string>();
	private readonly registrations = new Map<string, NatsTopology>();
	private readonly overlay: string;
	private readonly config: string;
	private memberUser?: {
		user: string;
		password: string;
		permissions: { publish: readonly string[]; subscribe: string[] };
	};

	constructor(
		private readonly lab: Pick<
			LocalBrokerLab,
			"compose" | "docker" | "password"
		>,
		root: string,
		private readonly witness: JetStreamGenerationWitness,
		readonly reconcile: GenerationDomain["reconcile"],
		readonly verifyCoverage: GenerationDomain["verifyCoverage"],
	) {
		this.config = join(root, "config");
		this.overlay = join(root, "compose.json");
	}

	async provision(
		manager: JetStreamManager,
		journal: DeploymentJournal,
		generation: string,
	) {
		const manifest = jobsManifest(generation);
		const options = profile;
		const admin = new NatsTopologyOperator(journal, manager, manifest, options);
		const registration = await admin.provision();
		this.registrations.set(
			generation,
			new NatsTopology(manifest, registration, options),
		);
	}

	snapshot(generation: string): NatsRegistration {
		const { topology, member } = this.route(generation);
		return {
			authority: topology.authority,
			streams: [
				topology.streamReceipt(member.topic),
				topology.streamReceipt(member.parking),
				topology.streamReceipt(member.parking, "replay"),
				topology.streamReceipt(member.parking, "control"),
			],
			consumers: [
				topology.consumerReceipt(member),
				topology.consumerReceipt(member, "replay"),
			],
		};
	}

	restore(generation: string, registration: NatsRegistration) {
		this.registrations.set(
			generation,
			new NatsTopology(jobsManifest(generation), registration, profile),
		);
	}

	route(generation: string) {
		const topology = this.registrations.get(generation);
		assert.ok(topology, "generation must be provisioned before admission");
		const member = topology.manifest.topics[0].subscriptions[0];
		const { stream, durable } = topology.consumerReceipt(member);
		const { subject } = addressFor(member.topic, generation);
		const parking = addressFor(member.parking, generation);
		const replay = natsReplayAddress(member, generation);
		return {
			topology,
			member,
			name: stream.stream,
			subject,
			durable,
			parking,
			control: addressFor(member.parking, generation, "control"),
			replay,
		};
	}

	broker(node: NodeName, generation: string) {
		return new NatsStreamsBroker({
			nats: this.options(node, `worker-${generation}`),
			topology: this.route(generation).topology,
			// Each worker in this cutover represents a separate application replica.
			admission: new DeliveryAdmission(),
			concurrency: 1,
		});
	}

	async verifyAuthority(authority: string) {
		this.witness.verifyAuthority(authority);
	}
	async reserve(intent: GenerationIntent, attempt: string) {
		return this.witness.reserve(intent, attempt);
	}
	async commit(intent: GenerationIntent, attempt: string) {
		this.witness.commit(intent, attempt);
	}
	isActive(intent: GenerationIntent) {
		return this.witness.isActive(intent);
	}
	async verifyActive(intent: GenerationIntent) {
		this.witness.verifyActive(intent);
	}
	async contain(intent: GenerationIntent) {
		for (const node of nodes) await this.reload(node, intent.to, []);
		for (const node of nodes) {
			await eventually(() => this.assertDenied(node, `worker-${intent.to}`));
			if (intent.from) await this.assertDenied(node, `worker-${intent.from}`);
		}
	}

	private password(principal: string) {
		return createHmac("sha256", this.lab.password)
			.update(principal)
			.digest("hex");
	}

	private settings(
		node: NodeName,
		generation: string,
		allow: readonly string[],
	) {
		const runtime = allow.map((gen) => {
			const route = this.route(gen);
			return {
				user: `worker-${gen}`,
				password: this.password(`worker-${gen}`),
				permissions: {
					publish: [
						route.subject,
						route.parking.subject,
						route.control.subject,
						`$JS.API.STREAM.INFO.${route.control.stream.name}`,
						`$JS.API.STREAM.MSG.GET.${route.control.stream.name}`,
						`$JS.API.STREAM.MSG.GET.${route.parking.stream.name}`,
						`$JS.API.STREAM.INFO.${route.name}`,
						`$JS.API.STREAM.INFO.${route.parking.stream.name}`,
						"$JS.API.INFO",
						`$JS.API.CONSUMER.INFO.${route.name}.${route.durable}`,
						`$JS.API.CONSUMER.MSG.NEXT.${route.name}.${route.durable}`,
						`$JS.ACK.${route.name}.${route.durable}.>`,
						`$JS.API.STREAM.INFO.${route.replay.stream.name}`,
						`$JS.API.CONSUMER.INFO.${route.replay.stream.name}.${route.replay.durable}`,
						`$JS.API.CONSUMER.MSG.NEXT.${route.replay.stream.name}.${route.replay.durable}`,
						`$JS.ACK.${route.replay.stream.name}.${route.replay.durable}.>`,
					],
					subscribe: [`_INBOX.worker-${gen}.>`],
				},
			};
		});
		const users = [
			{
				user: `admin-${generation}`,
				password: this.password(`admin-${generation}`),
			},
			...runtime,
			...(this.memberUser ? [this.memberUser] : []),
		];
		return {
			server_name: node,
			port: 4222,
			http: monitoring,
			authorization: { users },
			jetstream: {
				store_dir: "/data",
				max_file_store: 64 * 1024 ** 2,
				sync_interval: "always",
			},
			cluster: {
				name: "flume-lab",
				port: 6222,
				routes: nodes
					.filter((peer) => peer !== node)
					.map((peer) => `nats://${peer}:6222`),
			},
		};
	}

	async persist(node: NodeName, generation: string, allow: readonly string[]) {
		const file = join(this.config, `${node}.conf`);
		await writeFile(
			file,
			JSON.stringify(this.settings(node, generation, allow)),
			{ mode: 0o600, flush: true },
		);
		await this.compose("cp", file, `${node}:${serverConfig}`);
	}

	async start() {
		await mkdir(this.config, { mode: 0o700 });
		await writeFile(
			this.overlay,
			JSON.stringify({
				services: Object.fromEntries(
					nodes.map((node) => [
						node,
						{
							command: ["-c", serverConfig],
							healthcheck: everyStreamAndConsumerCurrent,
						},
					]),
				),
			}),
		);
		await this.compose("create", ...nodes);
		for (const node of nodes) await this.persist(node, "setup", []);
		await this.restart();
		await this.locate();
	}

	private compose(...args: string[]) {
		return this.lab.compose("-f", this.overlay, ...args);
	}
	private async restart() {
		const since = new Date().toISOString();
		try {
			await this.compose(
				"start",
				"--wait",
				"--wait-timeout",
				String(restartSeconds),
				...nodes,
			);
		} catch (cause) {
			const [status, log] = await Promise.all([
				this.compose(
					"ps",
					"--all",
					"--format",
					"{{.Name}} {{.Status}}",
					...nodes,
				),
				this.compose("logs", "--no-color", "--since", since, ...nodes),
			]);
			const lines = log.split("\n");
			const diagnostics = lines.filter((line) => !line.includes("[INF]"));
			throw new Error(
				[
					"JetStream restart failed",
					String(cause),
					status,
					...diagnostics.slice(-30),
				].join("\n"),
				{ cause },
			);
		}
	}

	async close() {
		await this.lab.compose("down", "--volumes", "--timeout", "2");
	}

	async locate() {
		for (const node of nodes) {
			const port = await this.compose("port", node, "4222");
			assert.match(port, /^127\.0\.0\.1:\d+$/);
			this.ports.set(node, port);
		}
	}

	options(node: NodeName, principal: string, address = this.ports.get(node)) {
		assert.ok(address);
		return {
			inboxPrefix: `_INBOX.${principal}`,
			servers: address,
			user: principal,
			pass: this.password(principal),
			ignoreClusterUpdates: true,
			reconnect: false,
			timeout: 1000,
		};
	}
	connection(
		node: NodeName,
		principal: string,
		address = this.ports.get(node),
	) {
		return connect(this.options(node, principal, address));
	}

	private async process(node: NodeName) {
		const id = await this.compose("ps", "-a", "-q", node);
		assert.match(id, /^[a-f0-9]{12,64}$/);
		const info = await this.lab.docker(
			"inspect",
			"-f",
			"{{.State.Running}} {{.State.StartedAt}}",
			id,
		);
		return { id, info };
	}

	async inventory(change: GenerationChange) {
		const prior = change.from ?? "setup";
		const snapshots = [];
		for (const node of nodes) {
			const connection = await this.connection(node, `admin-${prior}`);
			await connection.close();
			const process = await this.process(node);
			assert.match(process.info, /^true /);
			snapshots.push({ node, ...process });
		}
		return JSON.stringify(snapshots);
	}

	async withdraw(intent: GenerationIntent): Promise<GenerationFence> {
		await this.compose("stop", "--timeout", "2", ...nodes);
		for (const node of nodes) {
			assert.match((await this.process(node)).info, /^false /);
			await this.persist(node, intent.to, []);
		}
		await this.restart();
		await this.locate();
		return { receipt: intent.inventory, endpoints: nodes };
	}

	async assertDenied(node: NodeName, user: string) {
		const error = await this.connection(node, user).then(
			async (nc) => {
				await nc.close();
				return undefined;
			},
			(cause) => cause,
		);
		assert.ok(
			error instanceof Error &&
				/authorization violation|authentication/i.test(error.message),
			`old principal accepted or denial unverified at ${node}`,
		);
	}

	async verifyFence(intent: GenerationIntent, fence: GenerationFence) {
		assert.equal(fence.receipt, intent.inventory);
		const snapshots: { node: NodeName; id: string; info: string }[] =
			JSON.parse(intent.inventory);
		assert.deepEqual(
			snapshots.map((item) => item.node),
			nodes,
		);
		for (const snapshot of snapshots) {
			const current = await this.process(snapshot.node);
			assert.equal(current.id, snapshot.id);
			assert.match(current.info, /^true /);
			assert.notEqual(current.info, snapshot.info);
			await eventually(async () => {
				const nc = await this.connection(snapshot.node, `admin-${intent.to}`);
				await nc.close();
			});
			await this.assertDenied(snapshot.node, `admin-${intent.from ?? "setup"}`);
			if (intent.from)
				await this.assertDenied(snapshot.node, `worker-${intent.from}`);
			const persisted = await this.compose(
				"exec",
				"-T",
				snapshot.node,
				"cat",
				serverConfig,
			);
			assert.ok(
				[[], [intent.to]].some(
					(live) =>
						JSON.stringify(this.settings(snapshot.node, intent.to, live)) ===
						persisted,
				),
				"restart configuration can restore an unauthorized principal",
			);
		}
	}

	async reload(node: NodeName, generation: string, workers: readonly string[]) {
		await this.persist(node, generation, workers);
		await this.compose("kill", "-s", "SIGHUP", node);
	}

	async allowMember(principal: string, publish: readonly string[]) {
		this.memberUser = {
			user: principal,
			password: this.password(principal),
			permissions: { publish, subscribe: [`_INBOX.${principal}.>`] },
		};
		for (const node of nodes) await this.reload(node, "GREEN", ["GREEN"]);
		for (const node of nodes)
			await eventually(async () => {
				const connected = await this.connection(node, principal);
				await connected.close();
			});
	}

	async memberInventory() {
		const processes = await Promise.all(
			nodes.map(async (node) => ({ node, ...(await this.process(node)) })),
		);
		return { endpoints: nodes, receipt: JSON.stringify(processes) };
	}

	async retireMember() {
		await this.compose("stop", "--timeout", "2", ...nodes);
		for (const node of nodes)
			assert.match((await this.process(node)).info, /^false /);
		this.memberUser = undefined;
		for (const node of nodes) await this.persist(node, "GREEN", ["GREEN"]);
		await this.restart();
		await this.locate();
	}

	async verifyMemberRetired(inventory: string, principals: readonly string[]) {
		const previous: { node: NodeName; id: string; info: string }[] =
			JSON.parse(inventory);
		assert.deepEqual(
			previous.map((row) => row.node),
			nodes,
		);
		for (const prior of previous) {
			const current = await this.process(prior.node);
			assert.equal(current.id, prior.id);
			assert.match(current.info, /^true /);
			assert.notEqual(
				current.info,
				prior.info,
				"prior ingress process still running",
			);
			const persisted = await this.compose(
				"exec",
				"-T",
				prior.node,
				"cat",
				serverConfig,
			);
			const users: { user: string }[] =
				JSON.parse(persisted).authorization.users;
			for (const principal of principals) {
				assert.ok(
					users.every((row) => row.user !== principal),
					"credential present in restart configuration",
				);
				await this.assertDenied(prior.node, principal);
			}
			const admin = await this.connection(prior.node, "admin-GREEN");
			await admin.close();
		}
	}

	async admit(intent: GenerationIntent) {
		for (const node of nodes) await this.reload(node, intent.to, [intent.to]);
	}

	async verifyAdmission(intent: GenerationIntent) {
		for (const node of nodes)
			await eventually(async () => {
				const connection = await this.connection(node, `worker-${intent.to}`);
				await connection.close();
			});
	}
}
