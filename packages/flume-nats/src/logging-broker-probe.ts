import type { FailureObservation } from "@joaofnds/flume";
import { ConsoleProbeLogger, ProbeLogger } from "@joaofnds/flume";
import {
	BrokerProbe,
	ConsumerDegradation,
	ConsumerStall,
	ConsumerStop,
	DeliveryFailure,
	NatsDeliveryGap,
	ParkingIncident,
	RetryFallback,
} from "./broker-probe";

export class LoggingBrokerProbe implements BrokerProbe {
	constructor(
		private readonly logger: ProbeLogger = new ConsoleProbeLogger(),
	) {}

	policyFailed(failure: FailureObservation) {
		return this.logger.warn("flume.broker.policy_failed", { failure });
	}

	parkingStalled(incident: ParkingIncident) {
		return this.logger.error("flume.broker.parking_stalled", { ...incident });
	}

	deliveryGap(gap: NatsDeliveryGap) {
		return this.logger.error("flume.broker.delivery_gap", { ...gap });
	}

	connected() {
		return this.logger.info("flume.broker.connected", {});
	}

	disconnected() {
		return this.logger.error("flume.broker.disconnected", {});
	}

	reconnected() {
		return this.logger.info("flume.broker.reconnected", {});
	}

	statusWatchFailed(failure: FailureObservation) {
		return this.logger.error("flume.broker.status_watch_failed", { failure });
	}

	abandonedConnectionFailed(failure: FailureObservation) {
		return this.logger.warn("flume.broker.abandoned_connection_failed", {
			failure,
		});
	}

	retryFallback({ owner, reason }: RetryFallback) {
		return this.logger.warn("flume.broker.retry_fallback", { owner, reason });
	}

	deliveryFailed(failure: DeliveryFailure) {
		return this.logger[failure.parkingRetained ? "warn" : "error"](
			"flume.broker.delivery_failed",
			{
				error: failure.message,
				subject: failure.subject,
				durable: failure.durable,
				stage: failure.stage,
				dispatchEntered: failure.dispatchEntered,
				...(failure.position === undefined
					? {}
					: { position: failure.position }),
			},
		);
	}

	consumerStopped(stop: ConsumerStop) {
		return this.logger.error("flume.broker.consumer_stopped", {
			subject: stop.subject,
			durable: stop.durable,
			error: stop.error.message,
		});
	}

	consumerStalled(stall: ConsumerStall) {
		return this.logger.error("flume.broker.consumer_stalled", {
			subject: stall.subject,
			durable: stall.durable,
			reason: stall.reason,
			occurrences: stall.occurrences,
			consecutive: stall.consecutive,
		});
	}

	consumerDegraded(degradation: ConsumerDegradation) {
		const level =
			degradation.reason === "status_watch_failed" ? "error" : "warn";

		return this.logger[level]("flume.broker.consumer_degraded", {
			subject: degradation.subject,
			durable: degradation.durable,
			reason: degradation.reason,
			occurrences: degradation.occurrences,
		});
	}
}
