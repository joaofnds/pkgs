import { connect, NatsConnection } from "@nats-io/transport-node";

/** A connection to a cluster apart from flume, which dials only `urls`. The cluster also advertises its containers' own addresses, and a dial to one the host cannot reach takes the driver 20 s. */
export function clusterObserver(
	urls: readonly string[],
): Promise<NatsConnection> {
	return connect({ servers: [...urls], ignoreClusterUpdates: true });
}
