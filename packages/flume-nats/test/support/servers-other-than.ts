import { NatsCluster, NatsClusterServer } from "@joaofnds/flume-test-support";

export function serversOtherThan(
	excluded: NatsClusterServer,
): NatsClusterServer[] {
	return NatsCluster.servers.filter((server) => server !== excluded);
}
