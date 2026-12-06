import {
	BrokerProbe,
	RedisDeliveryGap,
	RedisDeliveryIssue,
	RedisParkingIncident,
	RedisUnreachableConfirmation,
} from "../broker-probe";
import { ConsumerStall } from "../consumer-stall";
import { ConsumerStop } from "../consumer-stop";

type ConnectionEvent = "connected" | "disconnected" | "reconnected";

export class RecordingBrokerProbe implements BrokerProbe {
	readonly connectionEvents: ConnectionEvent[] = [];
	readonly connectionAbandonedCalls: unknown[] = [];
	readonly reclaimedCounts: number[] = [];
	readonly reclaimFailures: unknown[] = [];
	readonly healthCheckFailures: unknown[] = [];
	readonly consumerStalledCalls: ConsumerStall[] = [];
	readonly consumerStoppedCalls: ConsumerStop[] = [];

	connected(): void {
		this.connectionEvents.push("connected");
	}

	disconnected(): void {
		this.connectionEvents.push("disconnected");
	}

	reconnected(): void {
		this.connectionEvents.push("reconnected");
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

	readonly nodeSizeUnknownCauses: unknown[] = [];
	nodeSizeUnknown(cause: unknown): void {
		this.nodeSizeUnknownCauses.push(cause);
	}

	readonly confirmUnreachableCalls: RedisUnreachableConfirmation[] = [];
	confirmUnreachable(unreachable: RedisUnreachableConfirmation): void {
		this.confirmUnreachableCalls.push(unreachable);
	}

	memoryUnboundedCalls = 0;
	memoryUnbounded(): void {
		this.memoryUnboundedCalls += 1;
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
