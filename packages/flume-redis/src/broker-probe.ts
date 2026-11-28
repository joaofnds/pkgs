import { FailureObservation } from "@joaofnds/flume";
import { ConsumerStall } from "./consumer-stall";
import { ConsumerStop } from "./consumer-stop";
import { RedriveResult } from "./redrive-result";

export interface BrokerProbe<Failure = FailureObservation> {
	connected(): void;
	disconnected(): void;
	reconnected(): void;
	connectionAbandoned(error: Failure): void;
	reclaimed(count: number): void;
	reclaimFailed(error: Failure): void;
	healthCheckFailed(error: Failure): void;
	redrove(result: RedriveResult): void;
	consumerStalled(stall: ConsumerStall<Failure>): void;
	consumerStopped(stop: ConsumerStop<Failure>): void;
}
