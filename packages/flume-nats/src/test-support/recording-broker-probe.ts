import { FailureObservation } from "@joaofnds/flume";

import { BrokerProbe } from "../broker-probe";

type ConnectionEvent = "connected" | "disconnected" | "reconnected";

export class RecordingBrokerProbe implements BrokerProbe {
	readonly connectionEvents: ConnectionEvent[] = [];
	readonly disconnections: FailureObservation[] = [];
	readonly dialFailures: FailureObservation[] = [];
	readonly authenticatorFailures: FailureObservation[] = [];
	readonly statusWatchFailures: FailureObservation[] = [];
	readonly abandonedConnectionFailures: FailureObservation[] = [];

	connected(): void {
		this.connectionEvents.push("connected");
	}

	disconnected(cause: FailureObservation): void {
		this.connectionEvents.push("disconnected");
		this.disconnections.push(cause);
	}

	reconnected(): void {
		this.connectionEvents.push("reconnected");
	}

	dialFailed(cause: FailureObservation): void {
		this.dialFailures.push(cause);
	}

	authenticatorFailed(cause: FailureObservation): void {
		this.authenticatorFailures.push(cause);
	}

	statusWatchFailed(cause: FailureObservation): void {
		this.statusWatchFailures.push(cause);
	}

	abandonedConnectionFailed(cause: FailureObservation): void {
		this.abandonedConnectionFailures.push(cause);
	}
}
