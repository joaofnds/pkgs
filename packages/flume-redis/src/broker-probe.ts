import { FailureObservation } from "@joaofnds/flume";

export interface RedisUnreachableConfirmation {
	readonly replicas: number;
	readonly connected: number;
}

/** The connection events, and the reports of a guarantee the server cannot keep. */
export interface BrokerProbe<Failure = FailureObservation> {
	/** The server refused to report its stream node size, so start could not check that the sweep's trims stay bounded. */
	nodeSizeUnknown?(cause: Failure): void;
	/** Fewer replicas are connected at start than `confirm: { replicas }` asks for, so every emit waits out its confirmation until enough connect. */
	confirmUnreachable?(unreachable: RedisUnreachableConfirmation): void;
	/** The server has no maxmemory, so nothing refuses emits before the host runs out of memory. */
	memoryUnbounded?(): void;
	/** A read of the server's memory failed, so emits keep to the last reading. Reports once until a read succeeds. */
	memoryUnknown?(cause: Failure): void;
	connected(): void;
	/** A connection was lost, and the broker dials it again until it closes. */
	disconnected(cause: Failure): void;
	reconnected(): void;
	/** A dial failed, and another follows. Reports each message once until a connection opens, since every connection meets the same outage. */
	dialFailed(cause: Failure): void;
}
