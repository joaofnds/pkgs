import { observeFailure, observeSafely } from "@joaofnds/flume";
import {
	BrokerProbe,
	RedisDeliveryGap,
	RedisDeliveryIssue,
	RedisParkingIncident,
	RedisUnreachableConfirmation,
} from "./broker-probe";
import { ConsumerStall } from "./consumer-stall";
import { ConsumerStop } from "./consumer-stop";

export class GuardedBrokerProbe implements BrokerProbe<unknown> {
	constructor(private readonly delegate: BrokerProbe) {}

	parkingIncident(incident: RedisParkingIncident) {
		observeSafely(() =>
			this.delegate.parkingIncident?.(Object.freeze({ ...incident })),
		);
	}

	policyFailed(cause: unknown): void {
		observeSafely(() => this.delegate.policyFailed?.(observeFailure(cause)));
	}

	nodeSizeUnknown(cause: unknown): void {
		observeSafely(() => this.delegate.nodeSizeUnknown?.(observeFailure(cause)));
	}

	confirmUnreachable(unreachable: RedisUnreachableConfirmation): void {
		observeSafely(() =>
			this.delegate.confirmUnreachable?.(Object.freeze({ ...unreachable })),
		);
	}

	memoryUnbounded(): void {
		observeSafely(() => this.delegate.memoryUnbounded?.());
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

	deliveryGap(gap: RedisDeliveryGap): void {
		observeSafely(() => this.delegate.deliveryGap?.(Object.freeze({ ...gap })));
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
