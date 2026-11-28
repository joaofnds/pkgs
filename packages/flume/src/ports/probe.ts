import { DeliveryMode } from "../domain/delivery-mode";
import { StartFrom } from "../domain/subscription";
import { ConsumerFailure } from "./consumer-lifetime";
import { ProcessingTiming } from "./processing-timing";

export interface TopicObservation {
	readonly name: string;
}

export interface SubscriptionObservation {
	readonly topic: string;
	readonly namespace?: string;
	readonly name: string;
	readonly delivery: DeliveryMode;
	readonly startFrom: StartFrom;
}

export interface DeliveryObservation {
	readonly topic: string;
	readonly id: string;
	readonly deliveryCount: number;
	readonly instanceId?: string;
}

export interface FailureObservation {
	readonly name: string;
	readonly message: string;
}

export interface ConsumerEndObservation {
	readonly scope: ConsumerFailure["scope"];
	readonly reason: ConsumerFailure["reason"];
	readonly topic?: string;
	readonly subscription?: string;
	readonly namespace?: string;
	readonly delivery?: DeliveryMode;
	readonly cause: FailureObservation;
}

export interface Probe {
	consumerEnded?(event: ConsumerEndObservation): void;
	policyFailed?(cause: FailureObservation): void;
	dispatched(topic: TopicObservation): void;
	dispatchFailed(topic: TopicObservation, error: FailureObservation): void;
	processed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		timing: ProcessingTiming,
	): void;
	failed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void;
	ackFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void;
	deadLettered(sub: SubscriptionObservation, msg: DeliveryObservation): void;
}
