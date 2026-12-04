import { FailureObservation } from "@joaofnds/flume";
import {
	BrokerProbe,
	ConsumerDegradation,
	ConsumerStall,
	ConsumerStop,
	DeliveryFailure,
	NatsDeliveryGap,
	ParkingIncident,
	RetryFallback,
} from "../broker-probe";

type ConnectionEvent = "connected" | "disconnected" | "reconnected";

export class RecordingBrokerProbe implements BrokerProbe {
	readonly connectionEvents: ConnectionEvent[] = [];
	readonly statusWatchFailures: FailureObservation[] = [];
	readonly abandonedConnectionFailures: FailureObservation[] = [];
	readonly retryFallbacks: RetryFallback[] = [];
	readonly deliveryFailures: DeliveryFailure[] = [];
	readonly consumerStoppedCalls: ConsumerStop[] = [];
	readonly consumerStalledCalls: ConsumerStall[] = [];
	readonly consumerDegradedCalls: ConsumerDegradation[] = [];

	readonly deliveryGaps: NatsDeliveryGap[] = [];
	readonly parkingIncidents: ParkingIncident[] = [];
	parkingStalled(incident: ParkingIncident) {
		this.parkingIncidents.push(incident);
	}

	deliveryGap(gap: NatsDeliveryGap): void {
		this.deliveryGaps.push(gap);
	}

	connected(): void {
		this.connectionEvents.push("connected");
	}

	disconnected(): void {
		this.connectionEvents.push("disconnected");
	}

	reconnected(): void {
		this.connectionEvents.push("reconnected");
	}

	statusWatchFailed(cause: FailureObservation): void {
		this.statusWatchFailures.push(cause);
	}

	abandonedConnectionFailed(cause: FailureObservation): void {
		this.abandonedConnectionFailures.push(cause);
	}

	retryFallback(fallback: RetryFallback): void {
		this.retryFallbacks.push(fallback);
	}

	deliveryFailed(failure: DeliveryFailure): void {
		this.deliveryFailures.push(failure);
	}

	consumerStopped(stop: ConsumerStop): void {
		this.consumerStoppedCalls.push(stop);
	}

	consumerStalled(stall: ConsumerStall): void {
		this.consumerStalledCalls.push(stall);
	}

	consumerDegraded(degradation: ConsumerDegradation): void {
		this.consumerDegradedCalls.push(degradation);
	}
}
