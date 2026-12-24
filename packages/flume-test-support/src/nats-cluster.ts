import { Clock, Random } from "@joaofnds/flume";
import { ComposeProject } from "./compose-project";
import { pollUntil } from "./poll-until";

export type NatsClusterServer = "n1" | "n2" | "n3";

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

	/** Waits out the elections that a server sets off when it comes back. */
	async untilHealthy({
		withinMs,
		clock,
	}: {
		readonly withinMs: number;
		readonly clock: Clock;
	}): Promise<void> {
		const addresses = await Promise.all(
			NatsCluster.servers.map((server) => this.project.address(server, 8222)),
		);

		await pollUntil(
			"every server of the cluster is healthy",
			async () => {
				const answers = await Promise.all(
					addresses.map((address) => fetch(`http://${address}/healthz`)),
				);

				return answers.every(({ ok }) => ok);
			},
			withinMs,
			clock,
		);
	}

	async pause(server: NatsClusterServer): Promise<void> {
		await this.project.pause(server);
	}

	async unpause(server: NatsClusterServer): Promise<void> {
		await this.project.unpause(server);
	}

	async kill(server: NatsClusterServer): Promise<void> {
		await this.project.kill(server);
	}

	async exitCode(server: NatsClusterServer): Promise<number> {
		return this.project.exitCode(server);
	}

	async stop(server: NatsClusterServer): Promise<void> {
		await this.project.stop(server);
	}

	async start(server: NatsClusterServer): Promise<void> {
		await this.project.start(server);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.project[Symbol.asyncDispose]();
	}
}
