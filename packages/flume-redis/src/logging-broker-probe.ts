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

	connected(): void | PromiseLike<void> {
		return this.logger.info("flume.broker.connected", {});
	}

	disconnected(): void | PromiseLike<void> {
		return this.logger.error("flume.broker.disconnected", {});
	}

	reconnected(): void | PromiseLike<void> {
		return this.logger.info("flume.broker.reconnected", {});
	}
}
