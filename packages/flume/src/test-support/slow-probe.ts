import { Probe } from "../ports/probe";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";

export const SLOW_PROBE_CALL_MS = 1_000;

export class SlowProbe implements Required<Probe> {
	readonly recorded = new FakeProbe();

	constructor(private readonly clock: FakeClock) {}

	handlerInvoked(...args: Parameters<FakeProbe["handlerInvoked"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.handlerInvoked(...args);
	}
	retryFallback(...args: Parameters<FakeProbe["retryFallback"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.retryFallback(...args);
	}
	settlementFailed(...args: Parameters<FakeProbe["settlementFailed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.settlementFailed(...args);
	}
	consumerEnded(...args: Parameters<FakeProbe["consumerEnded"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.consumerEnded(...args);
	}
	policyFailed(...args: Parameters<FakeProbe["policyFailed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.policyFailed(...args);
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
	published(...args: Parameters<FakeProbe["published"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.published(...args);
	}
	publishFailed(...args: Parameters<FakeProbe["publishFailed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.publishFailed(...args);
	}
	processed(...args: Parameters<FakeProbe["processed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.processed(...args);
	}
	failed(...args: Parameters<FakeProbe["failed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.failed(...args);
	}
	ackFailed(...args: Parameters<FakeProbe["ackFailed"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.ackFailed(...args);
	}
	deadLettered(...args: Parameters<FakeProbe["deadLettered"]>): void {
		this.clock.advance(SLOW_PROBE_CALL_MS);
		this.recorded.deadLettered(...args);
	}
}
