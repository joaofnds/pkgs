import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { RedisTransactions } from "../../src/redis-transactions";
import { OpenedConnections } from "./opened-connections";
import { SweepRuns } from "./sweep-runs";

export class OpenedSweep implements AsyncDisposable {
	readonly runs: SweepRuns;

	private constructor(
		readonly retention: RedisRetentionSweep,
		private readonly connections: OpenedConnections,
	) {
		this.runs = new SweepRuns(retention);
	}

	static async open(instanceId: string): Promise<OpenedSweep> {
		const connections = new OpenedConnections();
		const clock = new SystemClock();
		const retention = new RedisRetentionSweep(
			await connections.open(instanceId),
			new RedisTransactions(
				await connections.open(`${instanceId}-transaction`),
				{ clock, random: new SystemRandom() },
			),
			{ id: instanceId, clock },
		);

		return new OpenedSweep(retention, connections);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.connections.close();
	}
}
