import { ParkingCause } from "../domain/dead-letter";
import { DropCause } from "../domain/drop-cause";
import { FailureObservation } from "../ports/failure-observation";
import {
	DeliveryObservation,
	GapObservation,
	ParkedExpiryObservation,
	Probe,
	PublishFailureObservation,
	SubscriptionEndObservation,
	SubscriptionObservation,
	SweepFailureObservation,
	TopicObservation,
	TopologyDriftObservation,
	TopologyRereadFailureObservation,
} from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";

export interface HandledCall {
	sub: SubscriptionObservation;
	msg: DeliveryObservation;
	timing: ProcessingTiming;
}

export interface FailedCall {
	sub: SubscriptionObservation;
	msg: DeliveryObservation;
	error: FailureObservation;
}

export interface PublishFailedCall {
	topic: TopicObservation;
	failure: PublishFailureObservation;
}

export interface ParkedCall {
	sub: SubscriptionObservation;
	msg: DeliveryObservation;
	cause: ParkingCause;
}

export interface DroppedCall {
	sub: SubscriptionObservation;
	msg: DeliveryObservation;
	cause: DropCause;
}

export interface ReadFailedCall {
	sub: SubscriptionObservation;
	error: FailureObservation;
}

export interface SweepFailedCall {
	topic: TopicObservation;
	error: SweepFailureObservation;
}

export class FakeProbe implements Probe {
	readonly publishedTopics: TopicObservation[] = [];
	readonly publishFailedCalls: PublishFailedCall[] = [];
	readonly handledCalls: HandledCall[] = [];
	readonly failedCalls: FailedCall[] = [];
	readonly ackFailedCalls: FailedCall[] = [];
	readonly handBackFailedCalls: FailedCall[] = [];
	readonly leaseExtensionFailedCalls: FailedCall[] = [];
	readonly parkedCalls: ParkedCall[] = [];
	readonly droppedCalls: DroppedCall[] = [];
	readonly parkFailedCalls: FailedCall[] = [];
	readonly subscriptionEndings: SubscriptionEndObservation[] = [];
	readonly topologyDrifts: TopologyDriftObservation[] = [];
	readonly topologyRereadFailures: TopologyRereadFailureObservation[] = [];
	readonly readFailedCalls: ReadFailedCall[] = [];
	readonly sweepFailedCalls: SweepFailedCall[] = [];
	readonly gapCalls: GapObservation[] = [];
	readonly parkedExpiredCalls: ParkedExpiryObservation[] = [];

	subscriptionEnded(event: SubscriptionEndObservation): void {
		this.subscriptionEndings.push(event);
	}
	topologyDrift(drift: TopologyDriftObservation): void {
		this.topologyDrifts.push(drift);
	}
	topologyRereadFailed(failure: TopologyRereadFailureObservation): void {
		this.topologyRereadFailures.push(failure);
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
		this.publishedTopics.push(topic);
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
		error: FailureObservation,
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
