import { TopologyEntryAddress } from "@joaofnds/flume/adapter";

export function entryKey(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return `topic:${address.topic.name}`;

	return `subscription:${address.subscription.key()}`;
}
