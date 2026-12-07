import { FailureObservation } from "@joaofnds/flume";

export interface RedisUnreachableConfirmation {
	readonly replicas: number;
	readonly connected: number;
}

/** The connection events doc-79 Observability names, and the three reports of a start that found the server unable to keep a guarantee. */
export interface BrokerProbe<Failure = FailureObservation> {
	/** The server refused to report its stream node size, so start could not check that the sweep's trims stay bounded. */
	nodeSizeUnknown?(cause: Failure): void;
	/** Fewer replicas are connected at start than `confirm: { replicas }` asks for, so every emit waits out its confirmation until enough connect. */
	confirmUnreachable?(unreachable: RedisUnreachableConfirmation): void;
	/** The server has no maxmemory, so nothing refuses emits before the host runs out of memory. */
	memoryUnbounded?(): void;
	connected(): void;
	disconnected(): void;
	reconnected(): void;
}
