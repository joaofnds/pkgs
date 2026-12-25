import { ParkingCause } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { DropCause } from "../domain/drop-cause";
import { ConsumerFailure } from "./consumer-observation";
import { FailureObservation } from "./failure-observation";
import { ProcessingTiming } from "./processing-timing";
import { PublishRefusedReason } from "./publish-refused-error";
import { PublishRejectedReason } from "./publish-rejected-error";
import { PublishUnknownReason } from "./publish-unknown-error";
import { CountBound, CountedCause } from "./retention-sweep";
import { SweepRefusedReason } from "./sweep-refused-error";
import { TopologyReadRefusedReason } from "./topology-read-refused-error";
import { SettingValue } from "./topology-store";
import { TopologyWriteRefusedReason } from "./topology-write-refused-error";

export interface TopicObservation {
	readonly name: string;
}

export interface SubscriptionObservation {
	readonly topic: string;
	readonly namespace: string;
	readonly subscription: string;
	readonly delivery: DeliveryMode;
}

export type DeliveryStage =
	| "envelope"
	| "decode"
	| "handler"
	| "park"
	| "drop"
	| "nack"
	| "extend"
	| "ack";

export interface DeliveryObservation {
	readonly topic: string;
	readonly messageId: string;
	readonly eventId?: string;
	readonly producer?: string;
	readonly deliveryCount: number;
	readonly stage: DeliveryStage;
	readonly handlerInvoked: boolean;
	readonly instanceId?: string;
}

export interface AttemptFailureObservation extends FailureObservation {
	readonly handlerDurationMs?: number;
}

export interface PublishFailureObservation extends FailureObservation {
	readonly reason:
		PublishRefusedReason | PublishRejectedReason | PublishUnknownReason;
	readonly eventId: string;
}

export interface SweepFailureObservation extends FailureObservation {
	readonly reason?:
		SweepRefusedReason | TopologyReadRefusedReason | TopologyWriteRefusedReason;
}

export interface SubscriptionEndObservation extends SubscriptionObservation {
	readonly reason: ConsumerFailure["reason"];
	readonly cause?: FailureObservation;
}

export type WaitReason = "topic-not-declared" | "position-refused";

export interface SubscriptionWaitObservation extends SubscriptionObservation {
	readonly reason: WaitReason;
	readonly cause?: FailureObservation;
}

export interface TopologyDriftObservation {
	readonly topic: string;
	readonly namespace?: string;
	readonly subscription?: string;
	readonly field: string;
	readonly declared: SettingValue;
	readonly actual: SettingValue;
}

export interface TopologyRereadFailureObservation {
	readonly topic?: string;
	readonly namespace?: string;
	readonly subscription?: string;
	readonly cause: FailureObservation;
}

export interface GapObservation {
	readonly topic: string;
	readonly namespace: string;
	readonly subscription: string;
	readonly cause: CountedCause | "unknown";
	readonly count: number;
	readonly bound: CountBound | "unknown";
}

export interface ParkedExpiryObservation {
	readonly topic: string;
	readonly namespace: string;
	readonly subscription: string;
	readonly count: number;
	readonly bound: "exact" | "unknown";
}

export interface Probe {
	subscriptionWaiting(event: SubscriptionWaitObservation): void;
	subscriptionEnded(event: SubscriptionEndObservation): void;
	topologyDrift(drift: TopologyDriftObservation): void;
	topologyRereadFailed(failure: TopologyRereadFailureObservation): void;
	readFailed(sub: SubscriptionObservation, error: FailureObservation): void;
	sweepFailed(topic: TopicObservation, error: SweepFailureObservation): void;
	gap(gap: GapObservation): void;
	parkedExpired(expiry: ParkedExpiryObservation): void;
	published(topic: TopicObservation): void;
	publishFailed(
		topic: TopicObservation,
		failure: PublishFailureObservation,
	): void;
	handled(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		timing: ProcessingTiming,
	): void;
	failed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: AttemptFailureObservation,
	): void;
	ackFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void;
	handBackFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void;
	leaseExtensionFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void;
	parked(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		cause: ParkingCause,
	): void;
	dropped(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		cause: DropCause,
	): void;
	parkFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void;
}
