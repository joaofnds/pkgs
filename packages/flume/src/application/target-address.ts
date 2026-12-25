import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopologyEntryAddress } from "../ports/topology-store";
import { TopologyTarget } from "./topology-target";

export function targetAddress(
	target: TopologyTarget,
	{ field, namespace }: { readonly field: string; readonly namespace: string },
): TopologyEntryAddress {
	const { topic: topicName, subscription, ...unsupported } = target;

	refuseUnsupportedOptions(unsupported, field);

	const topic = new Topic(topicName);
	if (subscription !== undefined) {
		return {
			kind: "subscription",
			subscription: new SubscriptionAddress({
				topic,
				namespace,
				name: subscription,
			}),
		};
	}

	if ("subscription" in target) {
		throw new InvalidFlumeConfigurationError({
			field: `${field}.subscription`,
			requirement: "a subscription's name, or left out to name the topic",
		});
	}

	return { kind: "topic", topic };
}
