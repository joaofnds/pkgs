import { Subscription } from "../domain/subscription";
import { ConsumerState } from "../ports/consumer-observation";
import { WaitReason } from "../ports/probe";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";

export interface SubscriptionWaiting {
	readonly status: "waiting";
	readonly reason: WaitReason;
	readonly cause?: TopologyWriteRefusedError;
}

export type SubscriptionState = ConsumerState | SubscriptionWaiting;

export interface SubscriptionWait {
	readonly subscription: Subscription;
	readonly state: SubscriptionWaiting;
}

export const TOPIC_NOT_DECLARED: SubscriptionWaiting = Object.freeze({
	status: "waiting",
	reason: "topic-not-declared",
});

export function positionRefused(
	cause: TopologyWriteRefusedError,
): SubscriptionWaiting {
	return Object.freeze({
		status: "waiting",
		reason: "position-refused",
		cause,
	});
}
