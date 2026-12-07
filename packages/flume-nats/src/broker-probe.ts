import { FailureObservation } from "@joaofnds/flume";

/** The connection events of the JetStream adapter. */
export interface BrokerProbe {
	connected(): void;
	disconnected(): void;
	reconnected(): void;
	/** Watching the connection's status failed, so a later drop may go unreported. */
	statusWatchFailed(cause: FailureObservation): void;
	/** Closing a connection a failed start abandoned failed. */
	abandonedConnectionFailed(cause: FailureObservation): void;
}
