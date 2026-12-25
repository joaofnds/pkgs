import { ParkingCause } from "../domain/dead-letter";
import { DropCause } from "../domain/drop-cause";
import { FailureObservation } from "../ports/failure-observation";
import {
	AttemptFailureObservation,
	DeliveryObservation,
	GapObservation,
	ParkedExpiryObservation,
	Probe,
	PublishFailureObservation,
	SubscriptionEndObservation,
	SubscriptionObservation,
	SubscriptionWaitObservation,
	SweepFailureObservation,
	TopicObservation,
	TopologyDriftObservation,
	TopologyRereadFailureObservation,
} from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";

export interface HandledCall {
	readonly sub: SubscriptionObservation;
	readonly msg: DeliveryObservation;
	readonly timing: ProcessingTiming;
}

export interface FailedCall {
	readonly sub: SubscriptionObservation;
	readonly msg: DeliveryObservation;
	readonly error: FailureObservation;
}

export interface AttemptFailedCall {
	readonly sub: SubscriptionObservation;
	readonly msg: DeliveryObservation;
	readonly error: AttemptFailureObservation;
}

export interface PublishFailedCall {
	readonly topic: TopicObservation;
	readonly failure: PublishFailureObservation;
}

export interface ParkedCall {
	readonly sub: SubscriptionObservation;
	readonly msg: DeliveryObservation;
	readonly cause: ParkingCause;
}

export interface DroppedCall {
	readonly sub: SubscriptionObservation;
	readonly msg: DeliveryObservation;
	readonly cause: DropCause;
}

export interface ReadFailedCall {
	readonly sub: SubscriptionObservation;
	readonly error: FailureObservation;
}

export interface SweepFailedCall {
	readonly topic: TopicObservation;
	readonly error: SweepFailureObservation;
}

export class FakeProbe implements Probe {
	readonly publishedCalls: TopicObservation[] = [];
	readonly publishFailedCalls: PublishFailedCall[] = [];
	readonly handledCalls: HandledCall[] = [];
	readonly failedCalls: AttemptFailedCall[] = [];
	readonly ackFailedCalls: FailedCall[] = [];
	readonly handBackFailedCalls: FailedCall[] = [];
	readonly leaseExtensionFailedCalls: FailedCall[] = [];
	readonly parkedCalls: ParkedCall[] = [];
	readonly droppedCalls: DroppedCall[] = [];
	readonly parkFailedCalls: FailedCall[] = [];
	readonly subscriptionWaitingCalls: SubscriptionWaitObservation[] = [];
	readonly subscriptionEndedCalls: SubscriptionEndObservation[] = [];
	readonly topologyDriftCalls: TopologyDriftObservation[] = [];
	readonly topologyRereadFailedCalls: TopologyRereadFailureObservation[] = [];
	readonly readFailedCalls: ReadFailedCall[] = [];
	readonly sweepFailedCalls: SweepFailedCall[] = [];
	readonly gapCalls: GapObservation[] = [];
	readonly parkedExpiredCalls: ParkedExpiryObservation[] = [];

	reset(): void {
		const recorded: readonly unknown[][] = [
			this.publishedCalls,
			this.publishFailedCalls,
			this.handledCalls,
			this.failedCalls,
			this.ackFailedCalls,
			this.handBackFailedCalls,
			this.leaseExtensionFailedCalls,
			this.parkedCalls,
			this.droppedCalls,
			this.parkFailedCalls,
			this.subscriptionWaitingCalls,
			this.subscriptionEndedCalls,
			this.topologyDriftCalls,
			this.topologyRereadFailedCalls,
			this.readFailedCalls,
			this.sweepFailedCalls,
			this.gapCalls,
			this.parkedExpiredCalls,
		];
		for (const calls of recorded) calls.length = 0;
	}

	subscriptionWaiting(event: SubscriptionWaitObservation): void {
		this.subscriptionWaitingCalls.push(event);
	}
	subscriptionEnded(event: SubscriptionEndObservation): void {
		this.subscriptionEndedCalls.push(event);
	}
	topologyDrift(drift: TopologyDriftObservation): void {
		this.topologyDriftCalls.push(drift);
	}
	topologyRereadFailed(failure: TopologyRereadFailureObservation): void {
		this.topologyRereadFailedCalls.push(failure);
	}
	readFailed(sub: SubscriptionObservation, error: FailureObservation): void {
		this.readFailedCalls.push({ sub, error });
	}
	sweepFailed(topic: TopicObservation, error: SweepFailureObservation): void {
		this.sweepFailedCalls.push({ topic, error });
	}
	gap(gap: GapObservation): void {
		this.gapCalls.push(gap);
	}
	parkedExpired(expiry: ParkedExpiryObservation): void {
		this.parkedExpiredCalls.push(expiry);
	}
	published(topic: TopicObservation): void {
		this.publishedCalls.push(topic);
	}

	publishFailed(
		topic: TopicObservation,
		failure: PublishFailureObservation,
	): void {
		this.publishFailedCalls.push({ topic, failure });
	}

	handled(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		timing: ProcessingTiming,
	): void {
		this.handledCalls.push({ sub, msg, timing });
	}

	failed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: AttemptFailureObservation,
	): void {
		this.failedCalls.push({ sub, msg, error });
	}

	ackFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void {
		this.ackFailedCalls.push({ sub, msg, error });
	}

	handBackFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void {
		this.handBackFailedCalls.push({ sub, msg, error });
	}

	leaseExtensionFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void {
		this.leaseExtensionFailedCalls.push({ sub, msg, error });
	}

	parked(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		cause: ParkingCause,
	): void {
		this.parkedCalls.push({ sub, msg, cause });
	}

	dropped(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		cause: DropCause,
	): void {
		this.droppedCalls.push({ sub, msg, cause });
	}

	parkFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void {
		this.parkFailedCalls.push({ sub, msg, error });
	}
}
