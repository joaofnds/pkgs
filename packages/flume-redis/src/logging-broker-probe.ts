import {
	ConsoleProbeLogger,
	FailureObservation,
	ProbeLogger,
} from "@joaofnds/flume";
import { BrokerProbe, RedisUnreachableConfirmation } from "./broker-probe";

export class LoggingBrokerProbe implements BrokerProbe {
	constructor(
		private readonly logger: ProbeLogger = new ConsoleProbeLogger(),
	) {}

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

	memoryUnknown(failure: FailureObservation) {
		return this.logger.warn("flume.broker.memory_unknown", {
			failure: summaryOf(failure),
		});
	}

	connected(): void | PromiseLike<void> {
		return this.logger.info("flume.broker.connected", {});
	}

	disconnected(failure: FailureObservation): void | PromiseLike<void> {
		return this.logger.error("flume.broker.disconnected", {
			failure: summaryOf(failure),
		});
	}

	reconnected(): void | PromiseLike<void> {
		return this.logger.info("flume.broker.reconnected", {});
	}

	dialFailed(failure: FailureObservation): void | PromiseLike<void> {
		return this.logger.warn("flume.broker.dial_failed", {
			failure: summaryOf(failure),
		});
	}
}

/** The driver throws these, so their stacks name nothing in the service. */
function summaryOf({
	name,
	message,
}: FailureObservation): Omit<FailureObservation, "stack"> {
	return { name, message };
}
