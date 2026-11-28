import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { DeliveredMessage } from "../ports/consumer";
import { ConsumerFailure } from "../ports/consumer-lifetime";
import { observeFailure } from "../ports/observe-failure";
import { observeSafely } from "../ports/observe-safely";
import {
	DeliveryObservation,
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

	processed(
		sub: Subscription,
		msg: DeliveredMessage,
		timing: ProcessingTiming,
	): void {
		observeSafely(() =>
			this.delegate.processed(
				observeSubscription(sub),
				observeDelivery(msg),
				Object.freeze({
					handlerDurationMs: timing.handlerDurationMs,
					endToEndLatencyMs: timing.endToEndLatencyMs,
				}),
			),
		);
	}

	failed(sub: Subscription, msg: DeliveredMessage, error: unknown): void {
		observeSafely(() =>
			this.delegate.failed(
				observeSubscription(sub),
				observeDelivery(msg),
				observeFailure(error),
			),
		);
	}

	ackFailed(sub: Subscription, msg: DeliveredMessage, error: unknown): void {
		observeSafely(() =>
			this.delegate.ackFailed(
				observeSubscription(sub),
				observeDelivery(msg),
				observeFailure(error),
			),
		);
	}

	deadLettered(sub: Subscription, msg: DeliveredMessage): void {
		observeSafely(() =>
			this.delegate.deadLettered(
				observeSubscription(sub),
				observeDelivery(msg),
			),
		);
	}
}

function observeSubscription(sub: Subscription): SubscriptionObservation {
	return Object.freeze({
		topic: sub.topic.name,
		namespace: sub.namespace,
		name: sub.name,
		delivery: sub.delivery,
		startFrom: sub.startFrom,
	});
}

function observeDelivery(msg: DeliveredMessage): DeliveryObservation {
	return Object.freeze({
		topic: msg.topic.name,
		id: msg.id,
		deliveryCount: msg.deliveryCount,
		instanceId: msg.instanceId,
	});
}
