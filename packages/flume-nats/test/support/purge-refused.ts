import { JetStreamManager } from "@nats-io/jetstream";
import { purgedBy } from "./purged-by";

export function purgeRefused(
	manager: JetStreamManager,
	failure = new Error("the sweep stopped"),
): JetStreamManager {
	return purgedBy(manager, () => Promise.reject(failure));
}
