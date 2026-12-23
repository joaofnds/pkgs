import { FailureObservation, ProbeLogger } from "@joaofnds/flume";
import { BrokerProbe } from "./broker-probe";

export class LoggingBrokerProbe implements BrokerProbe {
	constructor(private readonly logger: ProbeLogger) {}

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

	authenticatorFailed(failure: FailureObservation) {
		return this.logger.warn("flume.broker.authenticator_failed", {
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

function summaryOf({
	name,
	message,
}: FailureObservation): Omit<FailureObservation, "stack"> {
	return { name, message };
}
