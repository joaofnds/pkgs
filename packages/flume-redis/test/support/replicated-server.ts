import { join } from "node:path";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { pollUntil, RedisReplication } from "@joaofnds/flume-test-support";
import { InspectedServer } from "./inspected-server";

const REPLICATION_FILE = join(__dirname, "..", "..", "replication.yaml");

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
		await pollUntil(
			"the replica finishes its first sync and follows the primary",
			async () =>
				/^slave0:.*state=online/m.test(
					await primary.client.info("replication"),
				),
			30_000,
			new SystemClock(),
		);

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
