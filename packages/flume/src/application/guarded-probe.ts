import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { observeSafely } from "../mechanism/observe-safely";
import { ConsumerFailure } from "../ports/consumer-observation";
import { observeFailure } from "../ports/observe-failure";
import {
	Probe,
	SweepFailureObservation,
	TopologyDriftObservation,
	TopologyRereadFailureObservation,
} from "../ports/probe";
import { PublishFailure } from "../ports/publish-failure";
import { ParkedExpiry, SweptGap } from "../ports/retention-sweep";
import { SweepRefusedError } from "../ports/sweep-refused-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { DeliveryProbe, ObservedDelivery } from "./delivery-probe";
import { subscriptionSource } from "./entry-source";
import { observeSubscription } from "./observe-subscription";
import { SubscriptionWaiting } from "./subscription-wait";

export class GuardedProbe {
	constructor(private readonly delegate: Probe) {}

	delivery(delivery: ObservedDelivery): DeliveryProbe {
		return new DeliveryProbe(this.delegate, delivery);
	}

	published(topic: Topic): void {
		observeSafely(() =>
			this.delegate.published(Object.freeze({ name: topic.name })),
		);
	}

	publishFailed(topic: Topic, failure: PublishFailure): void {
		observeSafely(() =>
			this.delegate.publishFailed(
				Object.freeze({ name: topic.name }),
				Object.freeze({
					name: failure.name,
					message: failure.message,
					reason: failure.reason,
					eventId: failure.eventId,
					...(failure.cause === undefined
						? {}
						: { cause: observeFailure(failure.cause) }),
				}),
			),
		);
	}

	subscriptionWaiting(
		sub: Subscription,
		{ reason, cause }: Omit<SubscriptionWaiting, "status">,
	): void {
		observeSafely(() =>
			this.delegate.subscriptionWaiting(
				Object.freeze({
					...observeSubscription(sub),
					reason,
					...(cause === undefined ? {} : { cause: observeFailure(cause) }),
				}),
			),
		);
	}

	subscriptionEnded(sub: Subscription, failure: ConsumerFailure): void {
		observeSafely(() =>
			this.delegate.subscriptionEnded(
				Object.freeze({
					...observeSubscription(sub),
					reason: failure.reason,
					...(failure.cause === undefined
						? {}
						: { cause: observeFailure(failure.cause) }),
				}),
			),
		);
	}

	topologyDrift(drift: TopologyDriftObservation): void {
		observeSafely(() =>
			this.delegate.topologyDrift(Object.freeze({ ...drift })),
		);
	}

	topologyRereadFailed(
		entry: Omit<TopologyRereadFailureObservation, "cause">,
		cause: unknown,
	): void {
		observeSafely(() =>
			this.delegate.topologyRereadFailed(
				Object.freeze({ ...entry, cause: observeFailure(cause) }),
			),
		);
	}

	readFailed(sub: Subscription, cause: unknown): void {
		observeSafely(() =>
			this.delegate.readFailed(observeSubscription(sub), observeFailure(cause)),
		);
	}

	sweepFailed(topic: Topic, cause: unknown): void {
		observeSafely(() =>
			this.delegate.sweepFailed(
				Object.freeze({ name: topic.name }),
				observeSweepFailure(cause),
			),
		);
	}

	gap({ subscription, cause, count, bound }: SweptGap): void {
		observeSafely(() =>
			this.delegate.gap(
				Object.freeze({
					...subscriptionSource(subscription),
					cause,
					count,
					bound,
				}),
			),
		);
	}

	parkedExpired({ subscription, count, bound }: ParkedExpiry): void {
		observeSafely(() =>
			this.delegate.parkedExpired(
				Object.freeze({
					...subscriptionSource(subscription),
					count,
					bound,
				}),
			),
		);
	}
}

function observeSweepFailure(cause: unknown): SweepFailureObservation {
	const failure = observeFailure(cause);

	if (
		cause instanceof SweepRefusedError ||
		cause instanceof TopologyReadRefusedError ||
		cause instanceof TopologyWriteRefusedError
	) {
		return Object.freeze({ ...failure, reason: cause.reason });
	}

	return failure;
}
