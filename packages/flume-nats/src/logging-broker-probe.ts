import type { FailureObservation } from "@joaofnds/flume";
import { ConsoleProbeLogger, ProbeLogger } from "@joaofnds/flume";
import { BrokerProbe } from "./broker-probe";

export class LoggingBrokerProbe implements BrokerProbe {
	constructor(
		private readonly logger: ProbeLogger = new ConsoleProbeLogger(),
	) {}

	connected() {
		return this.logger.info("flume.broker.connected", {});
	}

	disconnected() {
		return this.logger.error("flume.broker.disconnected", {});
	}

	reconnected() {
		return this.logger.info("flume.broker.reconnected", {});
	}

	dialFailed(failure: FailureObservation) {
		return this.logger.warn("flume.broker.dial_failed", {
			failure: summaryOf(failure),
		});
	}

	statusWatchFailed(failure: FailureObservation) {
		return this.logger.error("flume.broker.status_watch_failed", {
			failure: summaryOf(failure),
		});
	}

	abandonedConnectionFailed(failure: FailureObservation) {
		return this.logger.warn("flume.broker.abandoned_connection_failed", {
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
