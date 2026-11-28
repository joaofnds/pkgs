import {
	ConsoleProbeLogger,
	FailureObservation,
	ProbeLogger,
} from "@joaofnds/flume";
import { BrokerProbe } from "./broker-probe";
import { ConsumerStall } from "./consumer-stall";
import { ConsumerStop } from "./consumer-stop";
import { ReapResult } from "./reap-result";
import { RedriveResult } from "./redrive-result";

export class LoggingBrokerProbe implements BrokerProbe {
	constructor(
		private readonly logger: ProbeLogger = new ConsoleProbeLogger(),
	) {}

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

	reclaimed(count: number): void | PromiseLike<void> {
		return this.logger.info("flume.broker.reclaimed", { count });
	}

	reclaimFailed(error: FailureObservation): void | PromiseLike<void> {
		return this.logger.error("flume.broker.reclaim_failed", {
			error: error.message,
		});
	}

	reaped(result: ReapResult): void | PromiseLike<void> {
		return this.logger.info("flume.broker.reaped", {
			groupsDestroyed: result.groupsDestroyed,
			streamsTrimmed: result.streamsTrimmed,
		});
	}

	reapFailed(error: FailureObservation): void | PromiseLike<void> {
		return this.logger.warn("flume.broker.reap_failed", {
			error: error.message,
		});
	}

	heartbeatFailed(error: FailureObservation): void | PromiseLike<void> {
		return this.logger.warn("flume.broker.heartbeat_failed", {
			error: error.message,
		});
	}

	redrove(result: RedriveResult): void | PromiseLike<void> {
		return this.logger.info("flume.broker.redrove", {
			redriven: result.redriven,
			skipped: result.skipped,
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
