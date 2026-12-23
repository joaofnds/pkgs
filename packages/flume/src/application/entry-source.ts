import { TopologyDriftObservation } from "../ports/probe";
import { TopologyEntryAddress } from "../ports/topology-store";

export type EntrySource = Pick<
	TopologyDriftObservation,
	"topic" | "namespace" | "subscription"
>;

export function sourceOf(address: TopologyEntryAddress): EntrySource {
	if (address.kind === "topic") return { topic: address.topic.name };

	const { subscription } = address;

	return {
		topic: subscription.topic.name,
		namespace: subscription.namespace,
		subscription: subscription.name,
	};
}
