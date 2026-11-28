import { DEFAULT_TOPOLOGY_GENERATION, Subscription } from "@joaofnds/flume";
import { consumerAddressFor } from "../nats-address";

export function competingAddress(sub: Subscription) {
	return consumerAddressFor(sub, DEFAULT_TOPOLOGY_GENERATION, "unused");
}
