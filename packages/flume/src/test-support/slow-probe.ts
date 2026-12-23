import { Probe } from "../ports/probe";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";

export const SLOW_PROBE_CALL_MS = 1_000;

export class SlowProbe implements Probe {
	readonly recorded = new FakeProbe();

	constructor(private readonly clock: FakeClock) {}

	subscriptionEnded(...args: Parameters<FakeProbe["subscriptionEnded"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.subscriptionEnded(...args);
	}
	topologyDrift(...args: Parameters<FakeProbe["topologyDrift"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.topologyDrift(...args);
	}
	topologyRereadFailed(
		...args: Parameters<FakeProbe["topologyRereadFailed"]>
	): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.topologyRereadFailed(...args);
	}
	sweepFailed(...args: Parameters<FakeProbe["sweepFailed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.sweepFailed(...args);
	}
	gap(...args: Parameters<FakeProbe["gap"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.gap(...args);
	}
	parkedExpired(...args: Parameters<FakeProbe["parkedExpired"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.parkedExpired(...args);
	}
	readFailed(...args: Parameters<FakeProbe["readFailed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.readFailed(...args);
	}
	published(...args: Parameters<FakeProbe["published"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.published(...args);
	}
	publishFailed(...args: Parameters<FakeProbe["publishFailed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.publishFailed(...args);
	}
	handled(...args: Parameters<FakeProbe["handled"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.handled(...args);
	}
	failed(...args: Parameters<FakeProbe["failed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.failed(...args);
	}
	ackFailed(...args: Parameters<FakeProbe["ackFailed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.ackFailed(...args);
	}
	handBackFailed(...args: Parameters<FakeProbe["handBackFailed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.handBackFailed(...args);
	}
	leaseExtensionFailed(
		...args: Parameters<FakeProbe["leaseExtensionFailed"]>
	): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.leaseExtensionFailed(...args);
	}
	parked(...args: Parameters<FakeProbe["parked"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.parked(...args);
	}
	dropped(...args: Parameters<FakeProbe["dropped"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.dropped(...args);
	}
	parkFailed(...args: Parameters<FakeProbe["parkFailed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.parkFailed(...args);
	}
}
