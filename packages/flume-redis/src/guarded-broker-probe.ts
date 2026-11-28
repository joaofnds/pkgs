import { observeFailure, observeSafely } from "@joaofnds/flume";
import { BrokerProbe, RedisDeliveryIssue } from "./broker-probe";
import { ConsumerStall } from "./consumer-stall";
import { ConsumerStop } from "./consumer-stop";
import { RedriveResult } from "./redrive-result";

export class GuardedBrokerProbe implements BrokerProbe<unknown> {
	constructor(private readonly delegate: BrokerProbe) {}

	policyFailed(cause: unknown): void {
		observeSafely(() => this.delegate.policyFailed?.(observeFailure(cause)));
	}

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

	deliveryIssue(issue: RedisDeliveryIssue): void {
		observeSafely(() =>
			this.delegate.deliveryIssue?.(Object.freeze({ ...issue })),
		);
	}

	reclaimed(count: number): void {
		observeSafely(() => this.delegate.reclaimed(count));
	}

	reclaimFailed(error: unknown): void {
		observeSafely(() => this.delegate.reclaimFailed(observeFailure(error)));
	}

	healthCheckFailed(error: unknown): void {
		observeSafely(() => this.delegate.healthCheckFailed(observeFailure(error)));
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
