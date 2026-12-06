import { ParkingCause } from "../domain/dead-letter";
import {
	ConsumerEndObservation,
	DeliveryObservation,
	FailureObservation,
	GapObservation,
	ParkedExpiryObservation,
	Probe,
	PublishFailureObservation,
	SubscriptionObservation,
	SweepFailureObservation,
	TopicObservation,
	TopologyDriftObservation,
	TopologyRereadFailureObservation,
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

	topologyDrift(drift: TopologyDriftObservation): void | PromiseLike<void> {
		return this.logger.error("flume.topology_drift", { ...drift });
	}

	topologyRereadFailed(
		failure: TopologyRereadFailureObservation,
	): void | PromiseLike<void> {
		return this.logger.error("flume.topology_reread_failed", {
			...failure,
			cause: failure.cause.message,
		});
	}

	readFailed(
		sub: SubscriptionObservation,
		error: FailureObservation,
	): void | PromiseLike<void> {
		return this.logger.error("flume.read_failed", {
			subscription: sub.name,
			namespace: sub.namespace,
			topic: sub.topic,
			...(sub.instanceId === undefined ? {} : { instanceId: sub.instanceId }),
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

	published(topic: TopicObservation): void | PromiseLike<void> {
		return this.logger.info("flume.published", { topic: topic.name });
	}

	publishFailed(
		topic: TopicObservation,
		failure: PublishFailureObservation,
	): void | PromiseLike<void> {
		return this.logger.error("flume.publish_failed", {
			topic: topic.name,
			error: failure.name,
			reason: failure.reason,
			message: failure.message,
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
		cause: ParkingCause,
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
			subscription: sub.name,
			namespace: sub.namespace,
			topic: msg.topic,
			id: msg.id,
			...(msg.provenance && { position: msg.provenance.position }),
			...(msg.instanceId === undefined ? {} : { instanceId: msg.instanceId }),
			deliveryCount: msg.deliveryCount,
			...(msg.stage && { stage: msg.stage }),
			...(msg.handlerInvoked === undefined
				? {}
				: { handlerInvoked: msg.handlerInvoked }),
		};
	}
}
