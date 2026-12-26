import { join } from "node:path";

import { Random } from "@joaofnds/flume";
import { ComposeProject } from "@joaofnds/flume-test-support";
import { createClient } from "redis";

import { RedisClient } from "./redis-client";

const RESTART_FILE = join(import.meta.dirname, "..", "..", "restart.yaml");
const SERVICE = "redis";

export class RestartableRedis implements AsyncDisposable {
	private constructor(private readonly project: ComposeProject) {}

	static async up(random: Random): Promise<RestartableRedis> {
		return new RestartableRedis(
			await ComposeProject.up({
				file: RESTART_FILE,
				name: `pkgs-test-redis-restart-${random.id()}`,
			}),
		);
	}

	async url(): Promise<string> {
		return `redis://${await this.project.address(SERVICE, 6379)}`;
	}

	async stop(): Promise<void> {
		await this.project.stop(SERVICE);
	}

	async start(): Promise<void> {
		await this.project.start(SERVICE);
	}

	async withClient<T>(use: (client: RedisClient) => Promise<T>): Promise<T> {
		const client: RedisClient = createClient({ url: await this.url() });

		await client.connect();
		try {
			return await use(client);
		} finally {
			client.destroy();
		}
	}

	streamLength(stream: string): Promise<number> {
		return this.withClient((client) => client.xLen(stream));
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.project[Symbol.asyncDispose]();
	}
}
