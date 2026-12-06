import { ParkingCause } from "../domain/dead-letter";
import {
	ConsumerEndObservation,
	DeliveryObservation,
	FailureObservation,
	GapObservation,
	ParkedExpiryObservation,
	Probe,
	PublishFailureObservation,
	SubscriptionObservation,
	SweepFailureObservation,
	TopicObservation,
	TopologyDriftObservation,
	TopologyRereadFailureObservation,
} from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";

export interface ProcessedCall {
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

export interface AckFailedCall {
	sub: SubscriptionObservation;
	msg: DeliveryObservation;
	error: FailureObservation;
}

export interface ParkedCall {
	sub: SubscriptionObservation;
	msg: DeliveryObservation;
	cause: ParkingCause;
}

export interface DroppedCall {
	sub: SubscriptionObservation;
	msg: DeliveryObservation;
	cause: ParkingCause;
}

export interface ParkFailedCall {
	sub: SubscriptionObservation;
	msg: DeliveryObservation;
	error: FailureObservation;
}

export interface ReadFailedCall {
	sub: SubscriptionObservation;
	error: FailureObservation;
}

export interface SweepFailedCall {
	topic: TopicObservation;
	error: SweepFailureObservation;
}

export class FakeProbe implements Required<Probe> {
	readonly handlerInvocations: DeliveryObservation[] = [];
	readonly settlementFailedCalls: FailedCall[] = [];
	readonly publishedTopics: TopicObservation[] = [];
	readonly publishFailedCalls: PublishFailedCall[] = [];
	readonly processedCalls: ProcessedCall[] = [];
	readonly failedCalls: FailedCall[] = [];
	readonly ackFailedCalls: AckFailedCall[] = [];
	readonly parkedCalls: ParkedCall[] = [];
	readonly droppedCalls: DroppedCall[] = [];
	readonly parkFailedCalls: ParkFailedCall[] = [];
	readonly consumerEndings: ConsumerEndObservation[] = [];
	readonly policyFailures: FailureObservation[] = [];
	readonly topologyDrifts: TopologyDriftObservation[] = [];
	readonly topologyRereadFailures: TopologyRereadFailureObservation[] = [];
	readonly readFailedCalls: ReadFailedCall[] = [];
	readonly sweepFailedCalls: SweepFailedCall[] = [];
	readonly gapCalls: GapObservation[] = [];
	readonly parkedExpiredCalls: ParkedExpiryObservation[] = [];

	handlerInvoked(
		_sub: SubscriptionObservation,
		msg: DeliveryObservation,
	): void {
		this.handlerInvocations.push(msg);
	}
	settlementFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void {
		this.settlementFailedCalls.push({ sub, msg, error });
	}
	consumerEnded(event: ConsumerEndObservation): void {
		this.consumerEndings.push(event);
	}
	policyFailed(cause: FailureObservation): void {
		this.policyFailures.push(cause);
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

	processed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		timing: ProcessingTiming,
	): void {
		this.processedCalls.push({ sub, msg, timing });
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
		cause: ParkingCause,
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
