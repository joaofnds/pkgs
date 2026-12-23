import { NatsCluster, NatsClusterServer } from "@joaofnds/flume-test-support";

export function clusterUrls(
	cluster: NatsCluster,
	servers: readonly NatsClusterServer[] = NatsCluster.servers,
): Promise<string[]> {
	return Promise.all(servers.map((server) => cluster.url(server)));
}
