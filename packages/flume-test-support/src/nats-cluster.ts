import { Random } from "@joaofnds/flume";
import { ComposeProject } from "./compose-project";

export type NatsClusterServer = "n1" | "n2" | "n3";

/** Three JetStream servers of one Docker Compose project, each published on its own loopback port. */
export class NatsCluster implements AsyncDisposable {
	static readonly servers: readonly NatsClusterServer[] = ["n1", "n2", "n3"];

	private constructor(private readonly project: ComposeProject) {}

	static async start(
		composeFile: string,
		random: Random,
	): Promise<NatsCluster> {
		return new NatsCluster(
			await ComposeProject.up({
				file: composeFile,
				name: `pkgs-test-nats-cluster-${random.id()}`,
			}),
		);
	}

	async url(server: NatsClusterServer): Promise<string> {
		return `nats://${await this.project.address(server, 4222)}`;
	}

	async pause(server: NatsClusterServer): Promise<void> {
		await this.project.pause(server);
	}

	async unpause(server: NatsClusterServer): Promise<void> {
		await this.project.unpause(server);
	}

	/** Kills a server at once, so it hands nothing over to its peers. */
	async kill(server: NatsClusterServer): Promise<void> {
		await this.project.kill(server);
	}

	/** The code a server that no longer runs exited with: 137 once killed. */
	async exitCode(server: NatsClusterServer): Promise<number> {
		return this.project.exitCode(server);
	}

	async stop(server: NatsClusterServer): Promise<void> {
		await this.project.stop(server);
	}

	/** Starts a stopped server with the store it stopped with, and waits until it reports healthy. */
	async start(server: NatsClusterServer): Promise<void> {
		await this.project.start(server);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.project[Symbol.asyncDispose]();
	}
}
