import { BrokerProbe } from "../broker-probe";

export class ThrowingBrokerProbe implements BrokerProbe {
	connected(): void {
		throw new Error("broker probe boom");
	}
	disconnected(): void {
		throw new Error("broker probe boom");
	}
	reconnected(): void {
		throw new Error("broker probe boom");
	}
	connectionAbandoned(): void {
		throw new Error("broker probe boom");
	}
	reclaimed(): void {
		throw new Error("broker probe boom");
	}
	reclaimFailed(): void {
		throw new Error("broker probe boom");
	}
	healthCheckFailed(): void {
		throw new Error("broker probe boom");
	}
	consumerStalled(): void {
		throw new Error("broker probe boom");
	}
	consumerStopped(): void {
		throw new Error("broker probe boom");
	}
	parkingIncident(): void {
		throw new Error("broker probe boom");
	}
	policyFailed(): void {
		throw new Error("broker probe boom");
	}
	nodeSizeUnknown(): void {
		throw new Error("broker probe boom");
	}
	confirmUnreachable(): void {
		throw new Error("broker probe boom");
	}
	memoryUnbounded(): void {
		throw new Error("broker probe boom");
	}
	deliveryIssue(): void {
		throw new Error("broker probe boom");
	}
	deliveryGap(): void {
		throw new Error("broker probe boom");
	}
}
