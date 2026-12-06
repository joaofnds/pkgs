import { ParkingCause } from "../domain/dead-letter";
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

	consumerEnded(failure: ConsumerFailure, sub?: Subscription): void {
		observeSafely(() =>
			this.delegate.consumerEnded?.(
				Object.freeze({
					reason: failure.reason,
					topic: sub?.topic.name,
					subscription: sub?.name,
					namespace: sub?.namespace,
					delivery: sub?.delivery,
					cause: observeFailure(failure.cause),
				}),
			),
		);
	}

	policyFailed(cause: unknown): void {
		observeSafely(() => this.delegate.policyFailed?.(observeFailure(cause)));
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

	handlerInvoked(sub: Subscription, msg: DeliveredMessage): void {
		observeSafely(() =>
			this.delegate.handlerInvoked?.(
				observeSubscription(sub),
				observeDelivery(msg, "handler", true),
			),
		);
	}
	settlementFailed(
		sub: Subscription,
		msg: DeliveredMessage,
		error: unknown,
		stage: "nack" | "extend",
		handlerInvoked: boolean,
	): void {
		observeSafely(() =>
			this.delegate.settlementFailed?.(
				observeSubscription(sub),
				observeDelivery(msg, stage, handlerInvoked),
				observeFailure(error),
			),
		);
	}
	processed(
		sub: Subscription,
		msg: DeliveredMessage,
		timing: ProcessingTiming,
	): void {
		observeSafely(() =>
			this.delegate.processed(
				observeSubscription(sub),
				observeDelivery(msg, "ack", true),
				Object.freeze({
					handlerDurationMs: timing.handlerDurationMs,
					endToEndLatencyMs: timing.endToEndLatencyMs,
				}),
			),
		);
	}

	failed(
		sub: Subscription,
		msg: DeliveredMessage,
		error: unknown,
		stage?: DeliveryStage,
		handlerInvoked?: boolean,
	): void {
		observeSafely(() =>
			this.delegate.failed(
				observeSubscription(sub),
				observeDelivery(msg, stage, handlerInvoked),
				observeFailure(error),
			),
		);
	}

	ackFailed(
		sub: Subscription,
		msg: DeliveredMessage,
		error: unknown,
		handlerInvoked?: boolean,
	): void {
		observeSafely(() =>
			this.delegate.ackFailed(
				observeSubscription(sub),
				observeDelivery(msg, "ack", handlerInvoked),
				observeFailure(error),
			),
		);
	}

	parked(
		sub: Subscription,
		msg: DeliveredMessage,
		cause: ParkingCause,
		handlerInvoked?: boolean,
	): void {
		observeSafely(() =>
			this.delegate.parked(
				observeSubscription(sub),
				observeDelivery(msg, "park", handlerInvoked),
				cause,
			),
		);
	}

	dropped(
		sub: Subscription,
		msg: DeliveredMessage,
		cause: ParkingCause,
		handlerInvoked?: boolean,
	): void {
		observeSafely(() =>
			this.delegate.dropped?.(
				observeSubscription(sub),
				observeDelivery(msg, "drop", handlerInvoked),
				cause,
			),
		);
	}

	parkFailed(
		sub: Subscription,
		msg: DeliveredMessage,
		error: unknown,
		handlerInvoked?: boolean,
	): void {
		observeSafely(() =>
			this.delegate.parkFailed(
				observeSubscription(sub),
				observeDelivery(msg, "park", handlerInvoked),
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
	msg: DeliveredMessage,
	stage?: DeliveryStage,
	handlerInvoked?: boolean,
): DeliveryObservation {
	return Object.freeze({
		topic: msg.topic.name,
		id: msg.id,
		...(msg.provenance && {
			provenance: Object.freeze({ position: msg.provenance.position }),
		}),
		deliveryCount: msg.deliveryCount,
		...(stage && { stage }),
		...(handlerInvoked === undefined ? {} : { handlerInvoked }),
		instanceId: msg.instanceId,
	});
}
