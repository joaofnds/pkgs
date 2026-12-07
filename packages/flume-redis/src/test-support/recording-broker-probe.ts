import { BrokerProbe, RedisUnreachableConfirmation } from "../broker-probe";

type ConnectionEvent = "connected" | "disconnected" | "reconnected";

export class RecordingBrokerProbe implements BrokerProbe {
	readonly connectionEvents: ConnectionEvent[] = [];
	readonly nodeSizeUnknownCauses: unknown[] = [];
	readonly confirmUnreachableCalls: RedisUnreachableConfirmation[] = [];
	memoryUnboundedCalls = 0;

	connected(): void {
		this.connectionEvents.push("connected");
	}

	disconnected(): void {
		this.connectionEvents.push("disconnected");
	}

	reconnected(): void {
		this.connectionEvents.push("reconnected");
	}

	nodeSizeUnknown(cause: unknown): void {
		this.nodeSizeUnknownCauses.push(cause);
	}

	confirmUnreachable(unreachable: RedisUnreachableConfirmation): void {
		this.confirmUnreachableCalls.push(unreachable);
	}

	memoryUnbounded(): void {
		this.memoryUnboundedCalls += 1;
	}
}
