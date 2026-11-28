import { observeFailure, observeSafely } from "@joaofnds/flume";
import { BrokerProbe } from "./broker-probe";
import { ConsumerStall } from "./consumer-stall";
import { ConsumerStop } from "./consumer-stop";
import { ReapResult } from "./reap-result";
import { RedriveResult } from "./redrive-result";

export class GuardedBrokerProbe implements BrokerProbe<unknown> {
	constructor(private readonly delegate: BrokerProbe) {}

	connected(): void {
		observeSafely(() => this.delegate.connected());
	}

	disconnected(): void {
		observeSafely(() => this.delegate.disconnected());
	}

	reconnected(): void {
		observeSafely(() => this.delegate.reconnected());
	}

	connectionAbandoned(error: unknown): void {
		observeSafely(() =>
			this.delegate.connectionAbandoned(observeFailure(error)),
		);
	}

	reclaimed(count: number): void {
		observeSafely(() => this.delegate.reclaimed(count));
	}

	reclaimFailed(error: unknown): void {
		observeSafely(() => this.delegate.reclaimFailed(observeFailure(error)));
	}

	reaped(result: ReapResult): void {
		observeSafely(() =>
			this.delegate.reaped(
				Object.freeze({
					groupsDestroyed: result.groupsDestroyed,
					streamsTrimmed: result.streamsTrimmed,
				}),
			),
		);
	}

	reapFailed(error: unknown): void {
		observeSafely(() => this.delegate.reapFailed(observeFailure(error)));
	}

	heartbeatFailed(error: unknown): void {
		observeSafely(() => this.delegate.heartbeatFailed(observeFailure(error)));
	}

	redrove(result: RedriveResult): void {
		observeSafely(() =>
			this.delegate.redrove(
				Object.freeze({ redriven: result.redriven, skipped: result.skipped }),
			),
		);
	}

	consumerStalled(stall: ConsumerStall<unknown>): void {
		observeSafely(() =>
			this.delegate.consumerStalled(
				Object.freeze({
					stream: stall.stream,
					group: stall.group,
					consecutive: stall.consecutive,
					error: observeFailure(stall.error),
				}),
			),
		);
	}

	consumerStopped(stop: ConsumerStop<unknown>): void {
		observeSafely(() =>
			this.delegate.consumerStopped(
				Object.freeze({
					stream: stop.stream,
					group: stop.group,
					error: observeFailure(stop.error),
				}),
			),
		);
	}
}
