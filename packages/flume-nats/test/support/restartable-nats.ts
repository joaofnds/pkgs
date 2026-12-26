import { join } from "node:path";

import { Random } from "@joaofnds/flume";
import { ComposeProject } from "@joaofnds/flume-test-support";
import { JetStreamManager, jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";

const RESTART_FILE = join(import.meta.dirname, "..", "restart.yaml");
const SERVICE = "nats";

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

	/** A URL read before a start no longer answers, since Docker publishes a new port. */
	async url(): Promise<string> {
		return `nats://${await this.project.address(SERVICE, 4222)}`;
	}

	async stop(): Promise<void> {
		await this.project.stop(SERVICE);
	}

	async start(): Promise<void> {
		await this.project.start(SERVICE);
	}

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
