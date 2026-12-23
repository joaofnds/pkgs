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
import { PublishRefusedError } from "../ports/publish-refused-error";
import { PublishRejectedError } from "../ports/publish-rejected-error";
import { PublishUnknownError } from "../ports/publish-unknown-error";
import { ParkedExpiry, SweptGap } from "../ports/retention-sweep";
import { SweepRefusedError } from "../ports/sweep-refused-error";
import { DeliveryProbe, ObservedDelivery } from "./delivery-probe";
import { observeSubscription } from "./observe-subscription";

export type PublishFailure =
	PublishRefusedError | PublishRejectedError | PublishUnknownError;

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
					...(failure.cause === undefined
						? {}
						: { cause: observeFailure(failure.cause) }),
				}),
			),
		);
	}

	subscriptionEnded(failure: ConsumerFailure, sub?: Subscription): void {
		observeSafely(() =>
			this.delegate.subscriptionEnded?.(
				Object.freeze({
					reason: failure.reason,
					topic: sub?.topic.name,
					subscription: sub?.name,
					namespace: sub?.namespace,
					delivery: sub?.delivery,
					...(failure.cause === undefined
						? {}
						: { cause: observeFailure(failure.cause) }),
				}),
			),
		);
	}

	topologyDrift(drift: TopologyDriftObservation): void {
		observeSafely(() =>
			this.delegate.topologyDrift?.(Object.freeze({ ...drift })),
		);
	}

	topologyRereadFailed(
		entry: Omit<TopologyRereadFailureObservation, "cause">,
		cause: unknown,
	): void {
		observeSafely(() =>
			this.delegate.topologyRereadFailed?.(
				Object.freeze({ ...entry, cause: observeFailure(cause) }),
			),
		);
	}

	readFailed(sub: Subscription, cause: unknown): void {
		observeSafely(() =>
			this.delegate.readFailed?.(
				observeSubscription(sub),
				observeFailure(cause),
			),
		);
	}

	sweepFailed(topic: Topic, cause: unknown): void {
		observeSafely(() =>
			this.delegate.sweepFailed?.(
				Object.freeze({ name: topic.name }),
				observeSweepFailure(cause),
			),
		);
	}

	gap({ subscription, cause, count, bound }: SweptGap): void {
		observeSafely(() =>
			this.delegate.gap?.(
				Object.freeze({
					topic: subscription.topic.name,
					namespace: subscription.namespace,
					subscription: subscription.name,
					cause,
					count,
					bound,
				}),
			),
		);
	}

	parkedExpired({ subscription, count, bound }: ParkedExpiry): void {
		observeSafely(() =>
			this.delegate.parkedExpired?.(
				Object.freeze({
					topic: subscription.topic.name,
					namespace: subscription.namespace,
					subscription: subscription.name,
					count,
					bound,
				}),
			),
		);
	}
}

function observeSweepFailure(cause: unknown): SweepFailureObservation {
	const failure = observeFailure(cause);

	if (!(cause instanceof SweepRefusedError)) return failure;

	return Object.freeze({ ...failure, reason: cause.reason });
}
