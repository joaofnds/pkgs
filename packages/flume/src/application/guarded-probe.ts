import { ParkingCause } from "../domain/dead-letter";
import { DropCause } from "../domain/drop-cause";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { observeSafely } from "../mechanism/observe-safely";
import { DeliveredMessage } from "../ports/consumer";
import { ConsumerFailure } from "../ports/consumer-observation";
import { observeFailure } from "../ports/observe-failure";
import {
	DeliveryObservation,
	DeliveryStage,
	Probe,
	SubscriptionObservation,
	SweepFailureObservation,
	TopologyDriftObservation,
	TopologyRereadFailureObservation,
} from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { PublishRejectedError } from "../ports/publish-rejected-error";
import { PublishUnknownError } from "../ports/publish-unknown-error";
import { ParkedExpiry, SweptGap } from "../ports/retention-sweep";
import { SweepRefusedError } from "../ports/sweep-refused-error";

export interface AttemptReport {
	readonly sub: Subscription;
	readonly msg: DeliveredMessage;
	readonly handlerInvoked: boolean;
}

export type PublishFailure =
	PublishRefusedError | PublishRejectedError | PublishUnknownError;

export class GuardedProbe {
	constructor(private readonly delegate: Probe) {}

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

	settlementFailed(
		attempt: AttemptReport,
		error: unknown,
		stage: "nack" | "extend",
	): void {
		observeSafely(() =>
			this.delegate.ackFailed(
				observeSubscription(attempt.sub),
				observeDelivery(attempt, stage),
				observeFailure(error),
			),
		);
	}

	handled(attempt: AttemptReport, timing: ProcessingTiming): void {
		observeSafely(() =>
			this.delegate.handled(
				observeSubscription(attempt.sub),
				observeDelivery(attempt, "ack"),
				Object.freeze({
					handlerDurationMs: timing.handlerDurationMs,
					endToEndLatencyMs: timing.endToEndLatencyMs,
				}),
			),
		);
	}

	failed(attempt: AttemptReport, error: unknown, stage?: DeliveryStage): void {
		observeSafely(() =>
			this.delegate.failed(
				observeSubscription(attempt.sub),
				observeDelivery(attempt, stage),
				observeFailure(error),
			),
		);
	}

	ackFailed(attempt: AttemptReport, error: unknown): void {
		observeSafely(() =>
			this.delegate.ackFailed(
				observeSubscription(attempt.sub),
				observeDelivery(attempt, "ack"),
				observeFailure(error),
			),
		);
	}

	parked(attempt: AttemptReport, cause: ParkingCause): void {
		observeSafely(() =>
			this.delegate.parked(
				observeSubscription(attempt.sub),
				observeDelivery(attempt, "park"),
				cause,
			),
		);
	}

	dropped(attempt: AttemptReport, cause: DropCause): void {
		observeSafely(() =>
			this.delegate.dropped?.(
				observeSubscription(attempt.sub),
				observeDelivery(attempt, "drop"),
				cause,
			),
		);
	}

	parkFailed(attempt: AttemptReport, error: unknown): void {
		observeSafely(() =>
			this.delegate.parkFailed(
				observeSubscription(attempt.sub),
				observeDelivery(attempt, "park"),
				observeFailure(error),
			),
		);
	}
}

function observeSweepFailure(cause: unknown): SweepFailureObservation {
	const failure = observeFailure(cause);

	if (!(cause instanceof SweepRefusedError)) return failure;

	return Object.freeze({ ...failure, reason: cause.reason });
}

function observeSubscription(
	sub: Subscription,
	instanceId?: string,
): SubscriptionObservation {
	return Object.freeze({
		topic: sub.topic.name,
		namespace: sub.namespace,
		name: sub.name,
		delivery: sub.delivery,
		...(instanceId !== undefined && { instanceId }),
	});
}

function observeDelivery(
	{ msg, handlerInvoked }: AttemptReport,
	stage?: DeliveryStage,
): DeliveryObservation {
	return Object.freeze({
		topic: msg.topic.name,
		id: msg.id,
		deliveryCount: msg.deliveryCount,
		...(stage && { stage }),
		handlerInvoked,
		instanceId: msg.instanceId,
	});
}
