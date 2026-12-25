import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopologyTarget } from "../domain/topology-target";
import { TopologyEntryAddress } from "../ports/topology-store";
import { SubscriptionTarget } from "./subscription-target";

interface TargetScope {
	readonly field: string;
	readonly namespace: string;
}

export function targetAddress(
	target: TopologyTarget,
	{ field, namespace }: TargetScope,
): TopologyEntryAddress {
	requireTarget(target, field);

	const topic = new Topic(target.topic);
	if (target.subscription !== undefined) {
		return {
			kind: "subscription",
			subscription: new SubscriptionAddress({
				topic,
				namespace,
				name: target.subscription,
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

export function subscriptionAddress(
	target: SubscriptionTarget,
	{ field, namespace }: TargetScope,
): SubscriptionAddress {
	requireTarget(target, field);

	return new SubscriptionAddress({
		topic: new Topic(target.topic),
		namespace,
		name: target.subscription,
	});
}

function requireTarget(target: TopologyTarget, field: string): void {
	if (typeof target !== "object" || target === null) {
		throw new InvalidFlumeConfigurationError({
			field,
			requirement:
				'an object such as { topic: "orders", subscription: "charge" }',
		});
	}

	const { topic, subscription, ...unsupported } = target;

	refuseUnsupportedOptions(unsupported, field);
}
