import {
	DeliveryObservation,
	FailureObservation,
	Probe,
	PublishFailureObservation,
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

export interface PublishFailedCall {
	topic: TopicObservation;
	failure: PublishFailureObservation;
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
	readonly handlerInvocations: DeliveryObservation[] = [];
	readonly settlementFailedCalls: FailedCall[] = [];
	readonly retryFallbacks: string[] = [];
	readonly publishedTopics: TopicObservation[] = [];
	readonly publishFailedCalls: PublishFailedCall[] = [];
	readonly processedCalls: ProcessedCall[] = [];
	readonly failedCalls: FailedCall[] = [];
	readonly ackFailedCalls: AckFailedCall[] = [];
	readonly deadLetteredCalls: DeadLetteredCall[] = [];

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
	retryFallback(_sub: SubscriptionObservation, reason: string): void {
		this.retryFallbacks.push(reason);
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

	deadLettered(sub: SubscriptionObservation, msg: DeliveryObservation): void {
		this.deadLetteredCalls.push({ sub, msg });
	}
}
