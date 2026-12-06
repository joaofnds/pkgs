import { FailureObservation } from "@joaofnds/flume";
import { ConsumerStall } from "./consumer-stall";
import { ConsumerStop } from "./consumer-stop";

export interface RedisParkingIncident {
	readonly id: string;
	readonly level: "error";
	readonly sink: string;
	readonly status: "open" | "resolved";
	readonly openedAt: number;
	readonly resolvedAt?: number;
	readonly operation: string;
	readonly issue: string;
}

export interface RedisDeliveryIssue {
	readonly stream: string;
	readonly group: string;
	readonly id: string;
	readonly reason:
		| "trimmed-pending"
		| "missing-pending"
		| "changed-owner"
		| "invalid-count"
		| "oversized"
		| "dispatch-failed";
}

export interface RedisDeliveryGap {
	readonly stream: string;
	readonly group: string;
	readonly after: string;
	readonly through: string;
	readonly missed: number | "unknown";
}

export interface RedisUnreachableConfirmation {
	readonly replicas: number;
	readonly connected: number;
}

export interface BrokerProbe<Failure = FailureObservation> {
	parkingIncident?(incident: RedisParkingIncident): void;
	policyFailed?(cause: Failure): void;
	/** The server refused to report its stream node size, so start could not check that the sweep's trims stay bounded. */
	nodeSizeUnknown?(cause: Failure): void;
	/** Fewer replicas are connected at start than `confirm: { replicas }` asks for, so every emit waits out its confirmation until enough connect. */
	confirmUnreachable?(unreachable: RedisUnreachableConfirmation): void;
	/** The server has no maxmemory, so nothing refuses emits before the host runs out of memory. */
	memoryUnbounded?(): void;
	connected(): void;
	disconnected(): void;
	reconnected(): void;
	connectionAbandoned(error: Failure): void;
	deliveryIssue?(issue: RedisDeliveryIssue): void;
	deliveryGap?(gap: RedisDeliveryGap): void;
	reclaimed(count: number): void;
	reclaimFailed(error: Failure): void;
	healthCheckFailed(error: Failure): void;
	consumerStalled(stall: ConsumerStall<Failure>): void;
	consumerStopped(stop: ConsumerStop<Failure>): void;
}
