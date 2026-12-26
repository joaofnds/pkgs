import { join } from "node:path";

import { SystemRandom } from "@joaofnds/flume";
import { NatsCluster } from "@joaofnds/flume-test-support";

const CLUSTER_FILE = join(import.meta.dirname, "../..", "cluster.yaml");

export function startedCluster(): Promise<NatsCluster> {
	return NatsCluster.start(CLUSTER_FILE, new SystemRandom());
}
