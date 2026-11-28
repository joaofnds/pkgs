import { FailureObservation } from "@joaofnds/flume";
import { ConsumerStall } from "./consumer-stall";
import { ConsumerStop } from "./consumer-stop";
import { ReapResult } from "./reap-result";
import { RedriveResult } from "./redrive-result";

export interface BrokerProbe<Failure = FailureObservation> {
	connected(): void;
	disconnected(): void;
	reconnected(): void;
	connectionAbandoned(error: Failure): void;
	reclaimed(count: number): void;
	reclaimFailed(error: Failure): void;
	reaped(result: ReapResult): void;
	reapFailed(error: Failure): void;
	heartbeatFailed(error: Failure): void;
	redrove(result: RedriveResult): void;
	consumerStalled(stall: ConsumerStall<Failure>): void;
	consumerStopped(stop: ConsumerStop<Failure>): void;
}
