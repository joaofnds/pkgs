import { FailureObservation, ProbeLogger } from "@joaofnds/flume";

import { BrokerProbe, RedisUnreachableConfirmation } from "./broker-probe";

export class LoggingBrokerProbe implements BrokerProbe {
	constructor(private readonly logger: ProbeLogger) {}

	nodeSizeUnknown(failure: FailureObservation) {
		return this.logger.warn("flume.broker.node_size_unknown", {
			error: failure.message,
		});
	}

	confirmUnreachable(unreachable: RedisUnreachableConfirmation) {
		return this.logger.warn("flume.broker.confirm_unreachable", {
			...unreachable,
		});
	}

	memoryUnbounded() {
		return this.logger.warn("flume.broker.memory_unbounded", {});
	}

	memoryUnknown(failure: FailureObservation) {
		return this.logger.warn("flume.broker.memory_unknown", {
			error: failure.message,
		});
	}

	connected(): void | PromiseLike<void> {
		return this.logger.info("flume.broker.connected", {});
	}

	disconnected(failure: FailureObservation): void | PromiseLike<void> {
		return this.logger.error("flume.broker.disconnected", {
			error: failure.message,
		});
	}

	reconnected(): void | PromiseLike<void> {
		return this.logger.info("flume.broker.reconnected", {});
	}

	dialFailed(failure: FailureObservation): void | PromiseLike<void> {
		return this.logger.warn("flume.broker.dial_failed", {
			error: failure.message,
		});
	}
}
