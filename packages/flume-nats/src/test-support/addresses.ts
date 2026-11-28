import { DEFAULT_TOPOLOGY_GENERATION, Subscription } from "@joaofnds/flume";
import { consumerAddressFor, streamFor } from "../nats-address";

export const LIVE_STREAM = streamFor();

export function competingAddress(sub: Subscription) {
	return consumerAddressFor(sub, DEFAULT_TOPOLOGY_GENERATION, "unused");
}
