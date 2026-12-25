import { Probe } from "../ports/probe";
import { FakeBroker } from "../testing/fake-broker";
import { settlementOf } from "./settlement-of";

export type ProbeCall = ReturnType<typeof settlementOf> & {
	readonly call: "handled" | "failed" | "ackFailed" | "parked";
};

export class OrderProbe implements Probe {
	readonly calls: ProbeCall[] = [];

	constructor(private readonly broker: FakeBroker) {}

	published(): void {}

	publishFailed(): void {}

	subscriptionWaiting(): void {}

	subscriptionEnded(): void {}

	topologyDrift(): void {}

	topologyRereadFailed(): void {}

	readFailed(): void {}

	sweepFailed(): void {}

	gap(): void {}

	parkedExpired(): void {}

	dropped(): void {}

	handled(): void {
		this.record("handled");
	}

	failed(): void {
		this.record("failed");
	}

	ackFailed(): void {
		this.record("ackFailed");
	}

	handBackFailed(): void {}

	leaseExtensionFailed(): void {}

	parked(): void {
		this.record("parked");
	}

	parkFailed(): void {}

	private record(call: ProbeCall["call"]): void {
		this.calls.push({ call, ...settlementOf(this.broker.deliveries[0]) });
	}
}
