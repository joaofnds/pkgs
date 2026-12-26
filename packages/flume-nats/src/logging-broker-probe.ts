import { FailureObservation, ProbeLogger } from "@joaofnds/flume";

import { BrokerProbe } from "./broker-probe";

export class LoggingBrokerProbe implements BrokerProbe {
	constructor(private readonly logger: ProbeLogger) {}

	connected() {
		return this.logger.info("flume.broker.connected", {});
	}

	disconnected(failure: FailureObservation) {
		return this.logger.error("flume.broker.disconnected", {
			error: failure.message,
		});
	}

	reconnected() {
		return this.logger.info("flume.broker.reconnected", {});
	}

	dialFailed(failure: FailureObservation) {
		return this.logger.warn("flume.broker.dial_failed", {
			error: failure.message,
		});
	}

	authenticatorFailed(failure: FailureObservation) {
		return this.logger.warn("flume.broker.authenticator_failed", {
			error: failure.message,
		});
	}

	statusWatchFailed(failure: FailureObservation) {
		return this.logger.error("flume.broker.status_watch_failed", {
			error: failure.message,
		});
	}

	abandonedConnectionFailed(failure: FailureObservation) {
		return this.logger.warn("flume.broker.abandoned_connection_failed", {
			error: failure.message,
		});
	}
}
