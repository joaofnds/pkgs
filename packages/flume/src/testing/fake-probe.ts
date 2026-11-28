import {
	DeliveryObservation,
	FailureObservation,
	Probe,
	SubscriptionObservation,
	TopicObservation,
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

export interface DispatchFailedCall {
	topic: TopicObservation;
	error: FailureObservation;
}

export interface AckFailedCall {
	sub: SubscriptionObservation;
	msg: DeliveryObservation;
	error: FailureObservation;
}

export interface DeadLetteredCall {
	sub: SubscriptionObservation;
	msg: DeliveryObservation;
}

export class FakeProbe implements Probe {
	readonly dispatchedTopics: TopicObservation[] = [];
	readonly dispatchFailedCalls: DispatchFailedCall[] = [];
	readonly processedCalls: ProcessedCall[] = [];
	readonly failedCalls: FailedCall[] = [];
	readonly ackFailedCalls: AckFailedCall[] = [];
	readonly deadLetteredCalls: DeadLetteredCall[] = [];

	dispatched(topic: TopicObservation): void {
		this.dispatchedTopics.push(topic);
	}

	dispatchFailed(topic: TopicObservation, error: FailureObservation): void {
		this.dispatchFailedCalls.push({ topic, error });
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

	deadLettered(sub: SubscriptionObservation, msg: DeliveryObservation): void {
		this.deadLetteredCalls.push({ sub, msg });
	}
}
