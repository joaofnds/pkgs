import { FailureObservation } from "@joaofnds/flume";

import { BrokerProbe, RedisUnreachableConfirmation } from "../broker-probe";

type ConnectionEvent = "connected" | "disconnected" | "reconnected";

export class RecordingBrokerProbe implements BrokerProbe {
	readonly connectionEvents: ConnectionEvent[] = [];
	readonly disconnectedCauses: FailureObservation[] = [];
	readonly dialFailedCauses: FailureObservation[] = [];
	readonly nodeSizeUnknownCauses: unknown[] = [];
	readonly confirmUnreachableCalls: RedisUnreachableConfirmation[] = [];
	readonly memoryUnknownCauses: FailureObservation[] = [];
	memoryUnboundedCalls = 0;

	get dialFailedMessages(): string[] {
		return this.dialFailedCauses.map(({ message }) => message);
	}

	connected(): void {
		this.connectionEvents.push("connected");
	}

	disconnected(cause: FailureObservation): void {
		this.connectionEvents.push("disconnected");
		this.disconnectedCauses.push(cause);
	}

	reconnected(): void {
		this.connectionEvents.push("reconnected");
	}

	dialFailed(cause: FailureObservation): void {
		this.dialFailedCauses.push(cause);
	}

	nodeSizeUnknown(cause: unknown): void {
		this.nodeSizeUnknownCauses.push(cause);
	}

	confirmUnreachable(unreachable: RedisUnreachableConfirmation): void {
		this.confirmUnreachableCalls.push(unreachable);
	}

	memoryUnknown(cause: FailureObservation): void {
		this.memoryUnknownCauses.push(cause);
	}

	memoryUnbounded(): void {
		this.memoryUnboundedCalls += 1;
	}
}
