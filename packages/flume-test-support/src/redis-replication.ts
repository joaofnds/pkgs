import { Random } from "@joaofnds/flume";

import { ComposeProject } from "./compose-project";
import { Pause } from "./pause";

export type RedisReplicationServer = "primary" | "replica";

export class RedisReplication implements AsyncDisposable {
	private readonly replicaPause: Pause;

	private constructor(private readonly project: ComposeProject) {
		this.replicaPause = new Pause(() => project.unpause("replica"));
	}

	static async start(
		composeFile: string,
		random: Random,
	): Promise<RedisReplication> {
		return new RedisReplication(
			await ComposeProject.up({
				file: composeFile,
				name: `pkgs-test-redis-replication-${random.id()}`,
			}),
		);
	}

	async url(server: RedisReplicationServer): Promise<string> {
		return `redis://${await this.project.address(server, 6379)}`;
	}

	async pauseReplica(): Promise<void> {
		await this.replicaPause.begin(() => this.project.pause("replica"));
	}

	async resumeReplica(): Promise<void> {
		await this.replicaPause.end();
	}

	async pausePrimary(): Promise<void> {
		await this.project.pause("primary");
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.project[Symbol.asyncDispose]();
	}
}
