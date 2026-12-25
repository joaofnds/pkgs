import { FailureObservation } from "@joaofnds/flume";

export interface RedisUnreachableConfirmation {
	readonly replicas: number;
	readonly connected: number;
}

export interface BrokerProbe<Failure = FailureObservation> {
	/**
	 * The server refused to show its stream settings, so Flume could not check
	 * them.
	 */
	nodeSizeUnknown(cause: Failure): void;
	/** Emits end as unknown until enough replicas connect. */
	confirmUnreachable(unreachable: RedisUnreachableConfirmation): void;
	/** `maxmemory` is 0, so Flume cannot refuse emits before the host runs out. */
	memoryUnbounded(): void;
	/** Flume goes on with the last answer. */
	memoryUnknown(cause: Failure): void;
	connected(): void;
	disconnected(cause: Failure): void;
	reconnected(): void;
	dialFailed(cause: Failure): void;
}
