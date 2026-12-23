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
	dialFailed(): void {
		throw new Error("broker probe boom");
	}
	nodeSizeUnknown(): void {
		throw new Error("broker probe boom");
	}
	confirmUnreachable(): void {
		throw new Error("broker probe boom");
	}
	memoryUnknown(): void {
		throw new Error("broker probe boom");
	}
	memoryUnbounded(): void {
		throw new Error("broker probe boom");
	}
}
