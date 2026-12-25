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
	| "parse"
	| "handler"
	| "park"
	| "drop"
	| "nack"
	| "extend"
	| "ack";

export interface DeliveryObservation {
	readonly topic: string;
	/** Names the server's copy of the event, so one emitted twice has two. */
	readonly messageId: string;
	/** Absent, as is `producer`, when Flume could not read the message. */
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
	/** The server applies the setting it recorded, not the one in the code. */
	topologyDrift(drift: TopologyDriftObservation): void;
	/** Flume goes on with the settings it read last, and tries again. */
	topologyRereadFailed(failure: TopologyRereadFailureObservation): void;
	/** Flume tries again, until `subscriptionEnded` says that it gave up. */
	readFailed(sub: SubscriptionObservation, error: FailureObservation): void;
	/**
	 * Flume could not remove old events or refresh `gaps` and `backlog`. No event is
	 * lost, and it tries again.
	 */
	sweepFailed(topic: TopicObservation, error: SweepFailureObservation): void;
	/** Events left a topic before the subscription confirmed them. */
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
	/** The server may not know that the event is done, so it may run again. */
	ackFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void;
	/** The event runs again once its lease ends, not after its usual wait. */
	handBackFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void;
	/** Flume tries again. The event may run twice if its lease ends first. */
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
	/** A broadcast subscription gave up on the event, and nothing kept it. */
	dropped(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		cause: DropCause,
	): void;
	/**
	 * The event stays on the server, and its next delivery can run the handler
	 * again.
	 */
	parkFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void;
}
