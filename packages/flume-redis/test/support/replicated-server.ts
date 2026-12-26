import { join } from "node:path";

import { SystemRandom } from "@joaofnds/flume";
import { RedisReplication } from "@joaofnds/flume-test-support";

import { InspectedServer } from "./inspected-server";

const REPLICATION_FILE = join(
	import.meta.dirname,
	"..",
	"..",
	"replication.yaml",
);

export class ReplicatedServer implements AsyncDisposable {
	private constructor(
		readonly primary: InspectedServer,
		readonly url: string,
		private readonly replication: RedisReplication,
		private readonly resources: AsyncDisposableStack,
	) {}

	static async start(): Promise<ReplicatedServer> {
		await using starting = new AsyncDisposableStack();
		const replication = starting.use(
			await RedisReplication.start(REPLICATION_FILE, new SystemRandom()),
		);
		const url = await replication.url("primary");
		const primary = await InspectedServer.connect(url);

		starting.defer(() => primary.disconnect());

		return new ReplicatedServer(primary, url, replication, starting.move());
	}

	pauseReplica(): Promise<void> {
		return this.replication.pauseReplica();
	}

	resumeReplica(): Promise<void> {
		return this.replication.resumeReplica();
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.resources.disposeAsync();
	}
}
