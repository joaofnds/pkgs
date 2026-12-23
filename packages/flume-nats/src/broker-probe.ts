import { FailureObservation } from "@joaofnds/flume";

export interface BrokerProbe {
	connected(): void;
	disconnected(): void;
	reconnected(): void;
	dialFailed(cause: FailureObservation): void;
	authenticatorFailed(cause: FailureObservation): void;
	statusWatchFailed(cause: FailureObservation): void;
	abandonedConnectionFailed(cause: FailureObservation): void;
}
