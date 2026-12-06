import {
	ConsoleProbeLogger,
	FailureObservation,
	ProbeLogger,
} from "@joaofnds/flume";
import {
	BrokerProbe,
	RedisDeliveryGap,
	RedisDeliveryIssue,
	RedisParkingIncident,
	RedisUnreachableConfirmation,
} from "./broker-probe";
import { ConsumerStall } from "./consumer-stall";
import { ConsumerStop } from "./consumer-stop";

export class LoggingBrokerProbe implements BrokerProbe {
	constructor(
		private readonly logger: ProbeLogger = new ConsoleProbeLogger(),
	) {}

	parkingIncident(incident: RedisParkingIncident) {
		return this.logger.error("flume.broker.parking_exhausted", { ...incident });
	}

	policyFailed(failure: FailureObservation) {
		return this.logger.warn("flume.broker.policy_failed", { failure });
	}

	nodeSizeUnknown(failure: FailureObservation) {
		return this.logger.warn("flume.broker.node_size_unknown", { failure });
	}

	confirmUnreachable(unreachable: RedisUnreachableConfirmation) {
		return this.logger.warn("flume.broker.confirm_unreachable", {
			...unreachable,
		});
	}

	memoryUnbounded() {
		return this.logger.warn("flume.broker.memory_unbounded", {});
	}

	connected(): void | PromiseLike<void> {
		return this.logger.info("flume.broker.connected", {});
	}

	disconnected(): void | PromiseLike<void> {
		return this.logger.error("flume.broker.disconnected", {});
	}

	reconnected(): void | PromiseLike<void> {
		return this.logger.info("flume.broker.reconnected", {});
	}

	connectionAbandoned(error: FailureObservation): void | PromiseLike<void> {
		return this.logger.error("flume.broker.connection_abandoned", {
			error: error.message,
		});
	}

	deliveryIssue(issue: RedisDeliveryIssue): void | PromiseLike<void> {
		return this.logger.error("flume.broker.delivery_issue", { ...issue });
	}

	deliveryGap(gap: RedisDeliveryGap): void | PromiseLike<void> {
		return this.logger.error("flume.broker.delivery_gap", { ...gap });
	}

	reclaimed(count: number): void | PromiseLike<void> {
		return this.logger.info("flume.broker.reclaimed", { count });
	}

	reclaimFailed(error: FailureObservation): void | PromiseLike<void> {
		return this.logger.error("flume.broker.reclaim_failed", {
			error: error.message,
		});
	}

	healthCheckFailed(error: FailureObservation): void | PromiseLike<void> {
		return this.logger.warn("flume.broker.health_check_failed", {
			error: error.message,
		});
	}

	consumerStalled(stall: ConsumerStall): void | PromiseLike<void> {
		return this.logger.error("flume.broker.consumer_stalled", {
			stream: stall.stream,
			group: stall.group,
			consecutive: stall.consecutive,
			error: stall.error.message,
		});
	}

	consumerStopped(stop: ConsumerStop): void | PromiseLike<void> {
		return this.logger.error("flume.broker.consumer_stopped", {
			stream: stop.stream,
			group: stop.group,
			error: stop.error.message,
		});
	}
}
