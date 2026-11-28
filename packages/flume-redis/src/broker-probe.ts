import { DeliveryAdmissionError, FailureObservation } from "@joaofnds/flume";
import { ConsumerStall } from "./consumer-stall";
import { ConsumerStop } from "./consumer-stop";
import { RedriveResult } from "./redrive-result";

export interface RedisDeliveryIssue {
	readonly stream: string;
	readonly group: string;
	readonly id: string;
	readonly admission?: DeliveryAdmissionError["reason"];
	readonly reason:
		| "trimmed-pending"
		| "missing-pending"
		| "changed-owner"
		| "invalid-count"
		| "oversized"
		| "admission-refused"
		| "dispatch-failed";
}

export interface BrokerProbe<Failure = FailureObservation> {
	policyFailed?(cause: Failure): void;
	connected(): void;
	disconnected(): void;
	reconnected(): void;
	connectionAbandoned(error: Failure): void;
	deliveryIssue?(issue: RedisDeliveryIssue): void;
	reclaimed(count: number): void;
	reclaimFailed(error: Failure): void;
	healthCheckFailed(error: Failure): void;
	redrove(result: RedriveResult): void;
	consumerStalled(stall: ConsumerStall<Failure>): void;
	consumerStopped(stop: ConsumerStop<Failure>): void;
}
