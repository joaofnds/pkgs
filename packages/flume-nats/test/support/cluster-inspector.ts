import { JetStreamInspector } from "./jetstream-inspector";

export function clusterInspector(
	urls: readonly string[],
): Promise<JetStreamInspector> {
	return JetStreamInspector.connect({
		servers: Array.from(urls),
		// Without it, the driver spends 20 s on each dial to a container's own
		// address, which the host cannot reach.
		ignoreClusterUpdates: true,
	});
}
