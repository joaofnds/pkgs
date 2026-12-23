import { NatsCluster, NatsClusterServer } from "@joaofnds/flume-test-support";

export async function pausedServer(
	cluster: NatsCluster,
	server: NatsClusterServer,
): Promise<AsyncDisposable> {
	await cluster.pause(server);

	return { [Symbol.asyncDispose]: () => cluster.unpause(server) };
}
