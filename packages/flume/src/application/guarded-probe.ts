import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { DeliveredMessage } from "../ports/consumer";
import { ConsumerFailure } from "../ports/consumer-lifetime";
import { observeFailure } from "../ports/observe-failure";
import { observeSafely } from "../ports/observe-safely";
import {
	DeliveryObservation,
	DeliveryStage,
	Probe,
	SubscriptionObservation,
} from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";

export class GuardedProbe {
	constructor(private readonly delegate: Probe) {}

	dispatched(topic: Topic): void {
		observeSafely(() =>
			this.delegate.dispatched(Object.freeze({ name: topic.name })),
		);
	}

	dispatchFailed(topic: Topic, error: unknown): void {
		observeSafely(() =>
			this.delegate.dispatchFailed(
				Object.freeze({ name: topic.name }),
				observeFailure(error),
			),
		);
	}

	consumerEnded(failure: ConsumerFailure, sub?: Subscription): void {
		observeSafely(() =>
			this.delegate.consumerEnded?.(
				Object.freeze({
					scope: failure.scope,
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

	parkingHeld(sub: Subscription, msg: DeliveredMessage): void {
		observeSafely(() =>
			this.delegate.parkingHeld?.(
				observeSubscription(sub),
				observeDelivery(msg, "park", false),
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
		stage: "park" | "nack",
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
	retryFallback(
		sub: Subscription,
		reason: "invalid-delay" | "async-result" | "hook-threw",
		instanceId?: string,
	): void {
		observeSafely(() =>
			this.delegate.retryFallback?.(
				observeSubscription(sub, instanceId),
				reason,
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

	deadLettered(
		sub: Subscription,
		msg: DeliveredMessage,
		handlerInvoked?: boolean,
	): void {
		observeSafely(() =>
			this.delegate.deadLettered(
				observeSubscription(sub),
				observeDelivery(msg, "park", handlerInvoked),
			),
		);
	}
}

function observeSubscription(
	sub: Subscription,
	instanceId = sub.instanceId,
): SubscriptionObservation {
	return Object.freeze({
		topic: sub.topic.name,
		namespace: sub.namespace,
		name: sub.name,
		delivery: sub.delivery,
		startFrom: sub.startFrom,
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
			provenance: Object.freeze({
				generation: msg.provenance.generation,
				position: msg.provenance.position,
				...(msg.provenance.route && { route: msg.provenance.route }),
			}),
		}),
		deliveryCount: msg.deliveryCount,
		...(stage && { stage }),
		...(handlerInvoked === undefined ? {} : { handlerInvoked }),
		instanceId: msg.instanceId,
	});
}
