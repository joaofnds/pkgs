import { Probe } from "../ports/probe";

export class ThrowingProbe implements Probe {
	published(): void {
		throw new Error("probe boom");
	}
	publishFailed(): void {
		throw new Error("probe boom");
	}
	processed(): void {
		throw new Error("probe boom");
	}
	failed(): void {
		throw new Error("probe boom");
	}
	ackFailed(): void {
		throw new Error("probe boom");
	}
	deadLettered(): void {
		throw new Error("probe boom");
	}
}
