import { Probe } from "../ports/probe";

export class ThrowingProbe implements Required<Probe> {
	handlerInvoked(): void {
		throw new Error("probe boom");
	}
	settlementFailed(): void {
		throw new Error("probe boom");
	}
	consumerEnded(): void {
		throw new Error("probe boom");
	}
	policyFailed(): void {
		throw new Error("probe boom");
	}
	topologyDrift(): void {
		throw new Error("probe boom");
	}
	topologyRereadFailed(): void {
		throw new Error("probe boom");
	}
	readFailed(): void {
		throw new Error("probe boom");
	}
	sweepFailed(): void {
		throw new Error("probe boom");
	}
	gap(): void {
		throw new Error("probe boom");
	}
	parkedExpired(): void {
		throw new Error("probe boom");
	}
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
	parked(): void {
		throw new Error("probe boom");
	}
	dropped(): void {
		throw new Error("probe boom");
	}
	parkFailed(): void {
		throw new Error("probe boom");
	}
}
