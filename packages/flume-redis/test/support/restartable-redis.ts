import { join } from "node:path";
import { Random } from "@joaofnds/flume";
import { ComposeProject } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { RedisClient } from "./redis-reads";

const RESTART_FILE = join(__dirname, "..", "..", "restart.yaml");
const SERVICE = "redis";

/** A Redis server of its own that starts again with the data and configuration it stopped with. */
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

	/** Docker publishes the server on a new port at each start, so read the URL again after one. */
	async url(): Promise<string> {
		return `redis://${await this.project.address(SERVICE, 6379)}`;
	}

	async stop(): Promise<void> {
		await this.project.stop(SERVICE);
	}

	async start(): Promise<void> {
		await this.project.start(SERVICE);
	}

	/** Runs `use` with a client of its own, connected to the server where it is now. */
	async withClient<T>(use: (client: RedisClient) => Promise<T>): Promise<T> {
		const client: RedisClient = createClient({ url: await this.url() });
		await client.connect();
		try {
			return await use(client);
		} finally {
			client.destroy();
		}
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.project[Symbol.asyncDispose]();
	}
}
