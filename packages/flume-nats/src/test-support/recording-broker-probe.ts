import { FailureObservation } from "@joaofnds/flume";
import { BrokerProbe } from "../broker-probe";

type ConnectionEvent = "connected" | "disconnected" | "reconnected";

export class RecordingBrokerProbe implements BrokerProbe {
	readonly connectionEvents: ConnectionEvent[] = [];
	readonly statusWatchFailures: FailureObservation[] = [];
	readonly abandonedConnectionFailures: FailureObservation[] = [];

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
}
