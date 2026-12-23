import { FailureObservation } from "@joaofnds/flume";

export interface RedisUnreachableConfirmation {
	readonly replicas: number;
	readonly connected: number;
}

export interface BrokerProbe<Failure = FailureObservation> {
	nodeSizeUnknown?(cause: Failure): void;
	confirmUnreachable?(unreachable: RedisUnreachableConfirmation): void;
	memoryUnbounded?(): void;
	memoryUnknown?(cause: Failure): void;
	connected(): void;
	disconnected(cause: Failure): void;
	reconnected(): void;
	dialFailed(cause: Failure): void;
}
