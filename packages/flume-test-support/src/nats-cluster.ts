import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Random } from "@joaofnds/flume";

const exec = promisify(execFile);
const LOOPBACK_PORT = /^127\.0\.0\.1:\d+$/;

export type NatsClusterServer = "n1" | "n2" | "n3";

/** Three JetStream servers of one Docker Compose project, each published on its own loopback port. */
export class NatsCluster implements AsyncDisposable {
	static readonly servers: readonly NatsClusterServer[] = ["n1", "n2", "n3"];

	private constructor(
		private readonly composeFile: string,
		private readonly project: string,
	) {}

	static async start(
		composeFile: string,
		random: Random,
	): Promise<NatsCluster> {
		const cluster = new NatsCluster(
			composeFile,
			`pkgs-test-nats-cluster-${random.id()}`,
		);
		try {
			await cluster.compose("up", "-d", "--wait", "--wait-timeout", "60");
		} catch (error) {
			await cluster[Symbol.asyncDispose]();
			throw error;
		}
		return cluster;
	}

	/** Docker publishes a restarted server on a new port, so read the address after each start. */
	async url(server: NatsClusterServer): Promise<string> {
		const address = await this.compose("port", server, "4222");
		if (!LOOPBACK_PORT.test(address))
			throw new Error(`${server} publishes no loopback port: ${address}`);

		return `nats://${address}`;
	}

	async pause(server: NatsClusterServer): Promise<void> {
		await this.compose("pause", server);
	}

	async unpause(server: NatsClusterServer): Promise<void> {
		await this.compose("unpause", server);
	}

	async stop(server: NatsClusterServer): Promise<void> {
		await this.compose("stop", "--timeout", "1", server);
	}

	/** Starts a stopped server with the store it stopped with, and waits until it reports healthy. */
	async start(server: NatsClusterServer): Promise<void> {
		await this.compose("up", "-d", "--wait", "--wait-timeout", "60", server);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.compose("down", "--volumes", "--timeout", "1");
	}

	private async compose(...args: string[]): Promise<string> {
		const { stdout } = await exec(
			"docker",
			["compose", "-p", this.project, "-f", this.composeFile, ...args],
			{ timeout: 120_000 },
		);
		return stdout.trim();
	}
}
