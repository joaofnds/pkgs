import { FailureObservation } from "@joaofnds/flume";

export interface BrokerProbe {
	connected(): void;
	disconnected(cause: FailureObservation): void;
	reconnected(): void;
	dialFailed(cause: FailureObservation): void;
	/** Flume tried the last credentials it gave. */
	authenticatorFailed(cause: FailureObservation): void;
	/** Flume refuses every emit from now on, so restart the instance. */
	statusWatchFailed(cause: FailureObservation): void;
	/** A connection that opened after `start()` gave up could not be closed. */
	abandonedConnectionFailed(cause: FailureObservation): void;
}
