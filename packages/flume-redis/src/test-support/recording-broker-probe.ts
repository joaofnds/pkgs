import {
	BrokerProbe,
	RedisDeliveryGap,
	RedisDeliveryIssue,
	RedisParkingIncident,
} from "../broker-probe";
import { ConsumerStall } from "../consumer-stall";
import { ConsumerStop } from "../consumer-stop";

export class RecordingBrokerProbe implements BrokerProbe {
	connectedCount = 0;
	disconnectedCount = 0;
	reconnectedCount = 0;
	readonly connectionAbandonedCalls: unknown[] = [];
	readonly reclaimedCounts: number[] = [];
	readonly reclaimFailures: unknown[] = [];
	readonly healthCheckFailures: unknown[] = [];
	readonly consumerStalledCalls: ConsumerStall[] = [];
	readonly consumerStoppedCalls: ConsumerStop[] = [];

	connected(): void {
		this.connectedCount += 1;
	}

	disconnected(): void {
		this.disconnectedCount += 1;
	}

	reconnected(): void {
		this.reconnectedCount += 1;
	}

	connectionAbandoned(error: unknown): void {
		this.connectionAbandonedCalls.push(error);
	}

	readonly parkingIncidents: RedisParkingIncident[] = [];
	parkingIncident(incident: RedisParkingIncident): void {
		this.parkingIncidents.push(incident);
	}

	readonly policyFailures: unknown[] = [];
	policyFailed(cause: unknown): void {
		this.policyFailures.push(cause);
	}

	readonly deliveryIssues: RedisDeliveryIssue[] = [];
	deliveryIssue(issue: RedisDeliveryIssue): void {
		this.deliveryIssues.push(issue);
	}

	readonly deliveryGaps: RedisDeliveryGap[] = [];
	deliveryGap(gap: RedisDeliveryGap): void {
		this.deliveryGaps.push(gap);
	}

	reclaimed(count: number): void {
		this.reclaimedCounts.push(count);
	}

	reclaimFailed(error: unknown): void {
		this.reclaimFailures.push(error);
	}

	healthCheckFailed(error: unknown): void {
		this.healthCheckFailures.push(error);
	}

	consumerStalled(stall: ConsumerStall): void {
		this.consumerStalledCalls.push(stall);
	}

	consumerStopped(stop: ConsumerStop): void {
		this.consumerStoppedCalls.push(stop);
	}
}
