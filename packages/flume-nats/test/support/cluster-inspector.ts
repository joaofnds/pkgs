import { JetStreamInspector } from "./jetstream-inspector";

/** Dials only `urls`, since a cluster also advertises its containers' own addresses, and a dial to one the host cannot reach takes the driver 20 s. */
export function clusterInspector(
	urls: readonly string[],
): Promise<JetStreamInspector> {
	return JetStreamInspector.connect({
		servers: [...urls],
		ignoreClusterUpdates: true,
	});
}
