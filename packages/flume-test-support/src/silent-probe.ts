import { Probe } from "@joaofnds/flume";

export class SilentProbe implements Probe {
	published(): void {}
	publishFailed(): void {}
	handled(): void {}
	failed(): void {}
	ackFailed(): void {}
	handBackFailed(): void {}
	leaseExtensionFailed(): void {}
	parked(): void {}
	parkFailed(): void {}
	dropped(): void {}
	subscriptionWaiting(): void {}
	subscriptionEnded(): void {}
	topologyDrift(): void {}
	topologyRereadFailed(): void {}
	readFailed(): void {}
	sweepFailed(): void {}
	gap(): void {}
	parkedExpired(): void {}
}
