import { TopologyEntryAddress } from "@joaofnds/flume";

export function entryKey(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return `topic:${address.topic.key()}`;

	return `subscription:${address.subscription.key()}`;
}
