import {
	ConsumerEndObservation,
	DeliveryObservation,
	FailureObservation,
	Probe,
	SubscriptionObservation,
	TopicObservation,
} from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";
import { ConsoleProbeLogger } from "./console-probe-logger";
import { ProbeLogger } from "./probe-logger";

export class LoggingProbe implements Probe {
	constructor(
		private readonly logger: ProbeLogger = new ConsoleProbeLogger(),
	) {}

	settlementFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void | PromiseLike<void> {
		return this.logger.warn("flume.settlement_failed", {
			...this.context(sub, msg),
			error: error.message,
		});
	}
	retryFallback(
		sub: SubscriptionObservation,
		reason: string,
	): void | PromiseLike<void> {
		return this.logger.warn("flume.retry_fallback", {
			topic: sub.topic,
			subscription: sub.name,
			...(sub.namespace === undefined ? {} : { namespace: sub.namespace }),
			...(sub.instanceId !== undefined && { instanceId: sub.instanceId }),
			reason,
		});
	}
	consumerEnded(event: ConsumerEndObservation): void | PromiseLike<void> {
		return this.logger.error("flume.consumer_ended", {
			...event,
			cause: event.cause.message,
		});
	}

	policyFailed(cause: FailureObservation): void | PromiseLike<void> {
		return this.logger.error("flume.consumer_policy_failed", {
			error: cause.message,
		});
	}

	dispatched(topic: TopicObservation): void | PromiseLike<void> {
		return this.logger.info("flume.dispatched", { topic: topic.name });
	}

	dispatchFailed(
		topic: TopicObservation,
		error: FailureObservation,
	): void | PromiseLike<void> {
		return this.logger.error("flume.dispatch_failed", {
			topic: topic.name,
			error: error.message,
		});
	}

	processed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		timing: ProcessingTiming,
	): void | PromiseLike<void> {
		return this.logger.info("flume.processed", {
			...this.context(sub, msg),
			handlerDurationMs: timing.handlerDurationMs,
			endToEndLatencyMs: timing.endToEndLatencyMs,
		});
	}

	failed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void | PromiseLike<void> {
		return this.logger.warn("flume.failed", {
			...this.context(sub, msg),
			error: error.message,
		});
	}

	ackFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void | PromiseLike<void> {
		return this.logger.warn("flume.ack_failed", {
			...this.context(sub, msg),
			error: error.message,
		});
	}

	parkingHeld(sub: SubscriptionObservation, msg: DeliveryObservation) {
		return this.logger.warn("flume.parking_held", this.context(sub, msg));
	}

	deadLettered(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
	): void | PromiseLike<void> {
		return this.logger.error("flume.dead_lettered", this.context(sub, msg));
	}

	private context(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
	): Record<string, unknown> {
		return {
			subscription: sub.name,
			...(sub.namespace === undefined ? {} : { namespace: sub.namespace }),
			topic: msg.topic,
			id: msg.id,
			...(msg.provenance && {
				generation: msg.provenance.generation,
				position: msg.provenance.position,
				...(msg.provenance.route && { route: msg.provenance.route }),
			}),
			...(msg.instanceId === undefined ? {} : { instanceId: msg.instanceId }),
			deliveryCount: msg.deliveryCount,
			...(msg.stage && { stage: msg.stage }),
			...(msg.handlerInvoked === undefined
				? {}
				: { handlerInvoked: msg.handlerInvoked }),
		};
	}
}
