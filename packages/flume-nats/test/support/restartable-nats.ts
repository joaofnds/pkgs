import { join } from "node:path";
import { Random } from "@joaofnds/flume";
import { ComposeProject } from "@joaofnds/flume-test-support";
import { JetStreamManager, jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";

const RESTART_FILE = join(__dirname, "..", "restart.yaml");
const SERVICE = "nats";

/** A NATS server of its own that starts again with the streams it stopped with. */
export class RestartableNats implements AsyncDisposable {
	private constructor(private readonly project: ComposeProject) {}

	static async up(random: Random): Promise<RestartableNats> {
		return new RestartableNats(
			await ComposeProject.up({
				file: RESTART_FILE,
				name: `pkgs-test-nats-restart-${random.id()}`,
			}),
		);
	}

	/** Docker publishes the server on a new port at each start, so read the URL again after one. */
	async url(): Promise<string> {
		return `nats://${await this.project.address(SERVICE, 4222)}`;
	}

	async stop(): Promise<void> {
		await this.project.stop(SERVICE);
	}

	async start(): Promise<void> {
		await this.project.start(SERVICE);
	}

	/** Runs `use` with a manager on a connection of its own to the server where it is now. */
	async withManager<T>(
		use: (manager: JetStreamManager) => Promise<T>,
	): Promise<T> {
		const connection = await connect({ servers: await this.url() });
		try {
			return await use(await jetstreamManager(connection));
		} finally {
			await connection.close();
		}
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.project[Symbol.asyncDispose]();
	}
}
