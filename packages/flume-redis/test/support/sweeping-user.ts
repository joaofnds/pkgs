import { Clock, SystemRandom } from "@joaofnds/flume";

import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { RedisTransactions } from "../../src/redis-transactions";
import { InspectedServer } from "./inspected-server";
import { OpenedConnections } from "./opened-connections";
import { serverUser } from "./server-user";
import { SWEEP_INSTANCE_ID } from "./sweep-harness";

export interface SweepingUser extends AsyncDisposable {
	readonly name: string;
	readonly sweep: RedisRetentionSweep;
	grant(rules: string[]): Promise<void>;
}

export async function sweepingUser(
	server: InspectedServer,
	rules: readonly string[],
	clock: Clock,
): Promise<SweepingUser> {
	await using opening = new AsyncDisposableStack();
	const user = opening.use(await serverUser(server.client, rules));
	const { name, url } = user;
	const connections = opening.use(new OpenedConnections());
	const sweep = new RedisRetentionSweep(
		await connections.open(`${name}-control`, { url }),
		new RedisTransactions(
			await connections.open(`${name}-transaction`, { url }),
			{
				clock,
				random: new SystemRandom(),
			},
		),
		{ id: SWEEP_INSTANCE_ID, clock },
	);
	const opened = opening.move();

	return {
		name,
		sweep,
		grant: user.grant,
		[Symbol.asyncDispose]: () => opened.disposeAsync(),
	};
}
