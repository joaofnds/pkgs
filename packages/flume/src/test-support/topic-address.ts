import { Topic } from "../index";
import { TopologyEntryAddress } from "../ports/topology-store";

export function topicAddress(topic: string): TopologyEntryAddress {
	return { kind: "topic", topic: new Topic(topic) };
}
