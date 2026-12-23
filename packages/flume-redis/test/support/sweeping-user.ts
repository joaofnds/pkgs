import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { RedisTransactions } from "../../src/redis-transactions";
import { InspectedServer } from "./inspected-server";
import { OpenedConnections } from "./opened-connections";
import { serverUser } from "./server-user";
import { SWEEP_INSTANCE_ID } from "./sweep-harness";

export interface SweepingUser extends AsyncDisposable {
	readonly name: string;
	readonly sweep: RedisRetentionSweep;
}

export async function sweepingUser(
	server: InspectedServer,
	rules: readonly string[],
): Promise<SweepingUser> {
	const user = await serverUser(server.client, rules);
	const { name, url } = user;
	const connections = new OpenedConnections();

	return {
		name,
		sweep: new RedisRetentionSweep(
			await connections.open(`${name}-control`, url),
			new RedisTransactions(await connections.open(`${name}-transaction`, url)),
			SWEEP_INSTANCE_ID,
		),
		[Symbol.asyncDispose]: async () => {
			await connections.close();
			await user[Symbol.asyncDispose]();
		},
	};
}
