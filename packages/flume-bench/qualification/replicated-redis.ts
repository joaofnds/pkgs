import assert from "node:assert/strict";
import { eventually } from "./eventually";
import { LocalBrokerLab } from "./local-broker-lab";

export type RedisNode = "primary" | "replica";

const STREAM = "jobs";
const GROUP = "workers";
const WORKER = "worker-1";
const DURABLE_SETTINGS = {
	appendonly: "yes",
	appendfsync: "always",
	"maxmemory-policy": "noeviction",
};

export interface StoredJob {
	readonly id: string;
	readonly event: string;
}

export class ReplicatedRedis {
	constructor(private readonly lab: LocalBrokerLab) {}

	async durableSettings() {
		const nodes: readonly RedisNode[] = ["primary", "replica"];

		return Promise.all(
			nodes.map(async (node) => {
				const settings = await this.settings(node);

				assert.deepEqual(settings, DURABLE_SETTINGS);

				return { node, config: settings };
			}),
		);
	}

	async add(node: RedisNode, event: string): Promise<StoredJob> {
		const id = await this.cli(node, "XADD", STREAM, "*", "event", event);

		assert.match(id, /^\d+-\d+$/);

		return { id, event };
	}

	async requireHeld(node: RedisNode, { id, event }: StoredJob): Promise<void> {
		assert.equal(await this.read(node, id), [id, "event", event].join("\n"));
	}

	async requireMissing(node: RedisNode, { id }: StoredJob): Promise<void> {
		assert.equal(await this.read(node, id), "");
	}

	async deliverFrom(node: RedisNode, { id }: StoredJob): Promise<void> {
		await this.cli(node, "XGROUP", "CREATE", STREAM, GROUP, "0");

		const delivered = await this.cli(
			node,
			"XREADGROUP",
			"GROUP",
			GROUP,
			WORKER,
			"COUNT",
			"1",
			"STREAMS",
			STREAM,
			">",
		);

		assert.ok(delivered.split("\n").includes(id));
	}

	async requirePending(node: RedisNode, { id }: StoredJob): Promise<void> {
		const pending = await this.cli(
			node,
			"XPENDING",
			STREAM,
			GROUP,
			id,
			id,
			"1",
		);

		assert.deepEqual(pending.split("\n").slice(0, 2), [id, WORKER]);
	}

	async acknowledge(node: RedisNode, { id }: StoredJob): Promise<void> {
		assert.equal(await this.cli(node, "XACK", STREAM, GROUP, id), "1");
	}

	untilReplicating(): Promise<void> {
		return this.eventually(async () => {
			assert.match(
				await this.cli("replica", "INFO", "replication"),
				/master_link_status:up\b/,
			);
		});
	}

	async partitionReplica(): Promise<void> {
		await this.lab.docker(
			"network",
			"disconnect",
			`${this.lab.project}_default`,
			await this.lab.compose("ps", "-q", "replica"),
		);

		await this.cli("primary", "CLIENT", "KILL", "TYPE", "replica");

		await this.eventually(async () => {
			assert.match(
				await this.cli("primary", "INFO", "replication"),
				/connected_slaves:0\b/,
			);
		});
	}

	async killPrimary(): Promise<void> {
		await this.lab.compose("kill", "-s", "SIGKILL", "primary");
	}

	async startPrimary(): Promise<void> {
		await this.lab.compose("start", "primary");
	}

	async promoteReplica(): Promise<void> {
		await this.cli("replica", "REPLICAOF", "NO", "ONE");
	}

	eventually(observation: () => Promise<void>): Promise<void> {
		return eventually(observation, this.lab.interrupted);
	}

	private async settings(node: RedisNode): Promise<Record<string, string>> {
		const reply = await this.cli(
			node,
			"CONFIG",
			"GET",
			...Object.keys(DURABLE_SETTINGS),
		);
		const lines = reply.split("\n");

		return Object.fromEntries(
			Array.from({ length: lines.length / 2 }, (_, pair) =>
				lines.slice(2 * pair, 2 * pair + 2),
			),
		);
	}

	private read(node: RedisNode, id: string): Promise<string> {
		return this.cli(node, "XRANGE", STREAM, id, id);
	}

	private cli(node: RedisNode, ...command: string[]): Promise<string> {
		return this.lab.compose(
			"exec",
			"-T",
			node,
			"redis-cli",
			"-e",
			"--raw",
			...command,
		);
	}
}
