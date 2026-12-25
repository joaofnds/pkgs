import { ParkingCause } from "../domain/dead-letter";
import { DropCause } from "../domain/drop-cause";
import { FailureObservation } from "../ports/failure-observation";
import {
	AttemptFailureObservation,
	DeliveryObservation,
	GapObservation,
	ParkedExpiryObservation,
	Probe,
	PublishFailureObservation,
	SubscriptionEndObservation,
	SubscriptionObservation,
	SubscriptionWaitObservation,
	SweepFailureObservation,
	TopicObservation,
	TopologyDriftObservation,
	TopologyRereadFailureObservation,
} from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";
import { ProbeLogger } from "./probe-logger";

export class LoggingProbe implements Probe {
	constructor(private readonly logger: ProbeLogger) {}

	subscriptionWaiting(
		event: SubscriptionWaitObservation,
	): void | PromiseLike<void> {
		const { cause, ...waiting } = event;
		return this.logger.warn("flume.subscription_waiting", {
			...waiting,
			...(cause === undefined ? {} : { error: cause.message }),
		});
	}

	subscriptionEnded(
		event: SubscriptionEndObservation,
	): void | PromiseLike<void> {
		const { cause, ...ended } = event;
		return this.logger.error("flume.subscription_ended", {
			...ended,
			...(cause === undefined ? {} : { error: cause.message }),
		});
	}

	topologyDrift(drift: TopologyDriftObservation): void | PromiseLike<void> {
		return this.logger.warn("flume.topology_drift", { ...drift });
	}

	topologyRereadFailed(
		failure: TopologyRereadFailureObservation,
	): void | PromiseLike<void> {
		const { cause, ...entry } = failure;
		return this.logger.error("flume.topology_reread_failed", {
			...entry,
			error: cause.message,
		});
	}

	readFailed(
		sub: SubscriptionObservation,
		error: FailureObservation,
	): void | PromiseLike<void> {
		return this.logger.error("flume.read_failed", {
			subscription: sub.subscription,
			namespace: sub.namespace,
			topic: sub.topic,
			error: error.message,
		});
	}

	sweepFailed(
		topic: TopicObservation,
		error: SweepFailureObservation,
	): void | PromiseLike<void> {
		return this.logger.error("flume.sweep_failed", {
			topic: topic.name,
			error: error.message,
			reason: error.reason,
		});
	}

	gap(gap: GapObservation): void | PromiseLike<void> {
		return this.logger.error("flume.gap", { ...gap });
	}

	parkedExpired(expiry: ParkedExpiryObservation): void | PromiseLike<void> {
		return this.logger.error("flume.parked_expired", { ...expiry });
	}

	published(_topic: TopicObservation): void | PromiseLike<void> {}

	publishFailed(
		topic: TopicObservation,
		failure: PublishFailureObservation,
	): void | PromiseLike<void> {
		return this.logger.error("flume.publish_failed", {
			topic: topic.name,
			eventId: failure.eventId,
			error: failure.message,
			reason: failure.reason,
		});
	}

	handled(
		_sub: SubscriptionObservation,
		_msg: DeliveryObservation,
		_timing: ProcessingTiming,
	): void | PromiseLike<void> {}

	failed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: AttemptFailureObservation,
	): void | PromiseLike<void> {
		return this.logger.warn("flume.failed", {
			...this.context(sub, msg),
			error: error.message,
			stack: stackOf(error),
			handlerDurationMs: error.handlerDurationMs,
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

	handBackFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void | PromiseLike<void> {
		return this.logger.warn("flume.hand_back_failed", {
			...this.context(sub, msg),
			error: error.message,
		});
	}

	leaseExtensionFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void | PromiseLike<void> {
		return this.logger.warn("flume.lease_extension_failed", {
			...this.context(sub, msg),
			error: error.message,
		});
	}

	parked(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		cause: ParkingCause,
	): void | PromiseLike<void> {
		return this.logger.error("flume.parked", {
			...this.context(sub, msg),
			cause,
		});
	}

	dropped(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		cause: DropCause,
	): void | PromiseLike<void> {
		return this.logger.error("flume.dropped", {
			...this.context(sub, msg),
			cause,
		});
	}

	parkFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void | PromiseLike<void> {
		return this.logger.error("flume.park_failed", {
			...this.context(sub, msg),
			error: error.message,
		});
	}

	private context(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
	): Record<string, unknown> {
		return {
			subscription: sub.subscription,
			namespace: sub.namespace,
			topic: msg.topic,
			messageId: msg.messageId,
			eventId: msg.eventId,
			producer: msg.producer,
			instanceId: msg.instanceId,
			deliveryCount: msg.deliveryCount,
			stage: msg.stage,
			handlerInvoked: msg.handlerInvoked,
		};
	}
}

function stackOf({ name, message, stack, cause }: FailureObservation): string {
	const thrown = stack ?? `${name}: ${message}`;
	if (cause === undefined) return thrown;

	return `${thrown}\ncaused by: ${stackOf(cause)}`;
}
