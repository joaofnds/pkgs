import { FailureObservation } from "@joaofnds/flume";

export type StallReason = "heartbeats_missed" | "connection_lost";

export type DegradationReason =
	"no_responders" | "exceeded_limits" | "status_watch_failed";

export interface ConsumerStop {
	readonly subject: string;
	readonly durable: string;
	readonly error: FailureObservation;
}

export interface ConsumerStall {
	readonly subject: string;
	readonly durable: string;
	readonly reason: StallReason;
	readonly occurrences: number;
	readonly consecutive?: number;
}

export interface ConsumerDegradation {
	readonly subject: string;
	readonly durable: string;
	readonly reason: DegradationReason;
	readonly occurrences: number;
}

export interface BrokerProbe {
	connected(): void;
	disconnected(): void;
	reconnected(): void;
	deliveryFailed(error: FailureObservation): void;
	consumerStopped(stop: ConsumerStop): void;
	consumerStalled(stall: ConsumerStall): void;
	consumerDegraded(degradation: ConsumerDegradation): void;
}
