import { JetStreamManager, PurgeOpts } from "@nats-io/jetstream";
import { purgedBy } from "./purged-by";

export function purgesRecorded(
	manager: JetStreamManager,
	purges: (PurgeOpts | undefined)[],
): JetStreamManager {
	return purgedBy(manager, (stream, options) => {
		purges.push(options);
		return manager.streams.purge(stream, options);
	});
}
