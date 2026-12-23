import { JetStreamManager, PurgeOpts } from "@nats-io/jetstream";
import { withStreamCalls } from "./with-stream-calls";

export function purgesRecorded(
	manager: JetStreamManager,
	purges: (PurgeOpts | undefined)[],
): JetStreamManager {
	return withStreamCalls(manager, {
		purge: (stream, options) => {
			purges.push(options);

			return manager.streams.purge(stream, options);
		},
	});
}
