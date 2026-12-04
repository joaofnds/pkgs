import { BackoffFallback, FailureObservation } from "@joaofnds/flume";

export type StallReason =
	| "heartbeats_missed"
	| "connection_lost"
	| "topology_unavailable"
	| "execution_slots"
	| "max_ack_pending";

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

export type DeliveryFailurePoint =
	| {
			readonly stage: "pull";
			readonly dispatchEntered: false;
			readonly position?: never;
	  }
	| {
			readonly stage: "delivery";
			readonly dispatchEntered: boolean;
			readonly position?: string;
	  };

export type DeliveryFailure = DeliveryFailurePoint &
	FailureObservation & {
		readonly parkingRetained?: true;
		readonly subject: string;
		readonly durable: string;
	};

export interface RetryFallback {
	readonly owner: string;
	readonly reason: BackoffFallback;
}

export interface ParkingIncident {
	readonly id: string;
	readonly subject: string;
	readonly position: string;
	readonly attempts: number;
	readonly elapsedMs: number;
}

export interface NatsDeliveryGap {
	readonly stream: string;
	readonly durable: string;
	readonly after: number;
	readonly through: number;
	readonly missed: number | "unknown";
}

export interface BrokerProbe {
	parkingStalled?(incident: ParkingIncident): void;
	deliveryGap?(gap: NatsDeliveryGap): void;
	policyFailed?(cause: FailureObservation): void;
	connected(): void;
	disconnected(): void;
	reconnected(): void;
	statusWatchFailed(cause: FailureObservation): void;
	abandonedConnectionFailed(cause: FailureObservation): void;
	retryFallback?(fallback: RetryFallback): void;
	deliveryFailed(failure: DeliveryFailure): void;
	consumerStopped(stop: ConsumerStop): void;
	consumerStalled(stall: ConsumerStall): void;
	consumerDegraded(degradation: ConsumerDegradation): void;
}
