import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { SubscriptionAddress } from "../domain/subscription-address";
import { topicOf } from "../domain/typed-topic";
import { TopologyEntryAddress } from "../ports/topology-store";
import { SubscriptionTarget } from "./subscription-target";
import { TopicTarget } from "./topic-target";

interface TargetScope {
	readonly field: string;
	readonly namespace: string;
}

export function targetAddress(
	target: TopicTarget | SubscriptionTarget,
	scope: TargetScope,
): TopologyEntryAddress {
	requireTarget(target, scope.field);

	if ("subscription" in target) {
		return {
			kind: "subscription",
			subscription: subscriptionAddress(target, scope),
		};
	}

	return { kind: "topic", topic: topicOf(target.topic) };
}

export function subscriptionAddress(
	target: SubscriptionTarget,
	{ field, namespace }: TargetScope,
): SubscriptionAddress {
	requireTarget(target, field);

	return new SubscriptionAddress({
		topic: topicOf(target.topic),
		namespace,
		name: target.subscription,
	});
}

function requireTarget(
	target: TopicTarget & Partial<SubscriptionTarget>,
	field: string,
): void {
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
