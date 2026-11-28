import {
	ConsoleProbeLogger,
	FailureObservation,
	ProbeLogger,
} from "@joaofnds/flume";
import {
	BrokerProbe,
	ConsumerDegradation,
	ConsumerStall,
	ConsumerStop,
} from "./broker-probe";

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

	deliveryFailed(error: FailureObservation) {
		return this.logger.error("flume.broker.delivery_failed", {
			error: error.message,
		});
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
