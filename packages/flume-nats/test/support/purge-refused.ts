import { JetStreamManager } from "@nats-io/jetstream";

import { withStreamCalls } from "./with-stream-calls";

export function purgeRefused(
	manager: JetStreamManager,
	failure = new Error("the sweep stopped"),
): JetStreamManager {
	return withStreamCalls(manager, { purge: () => Promise.reject(failure) });
}
