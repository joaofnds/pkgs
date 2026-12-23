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
	authenticatorFailed(): void {
		throw new Error("broker probe boom");
	}
	statusWatchFailed(): void {
		throw new Error("broker probe boom");
	}
	abandonedConnectionFailed(): void {
		throw new Error("broker probe boom");
	}
}
