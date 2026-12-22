import { ParkingCause } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { DropCause } from "../domain/drop-cause";
import { ConsumerFailure } from "./consumer-observation";
import { ProcessingTiming } from "./processing-timing";
import { PublishRefusedReason } from "./publish-refused-error";
import { PublishRejectedReason } from "./publish-rejected-error";
import { PublishUnknownReason } from "./publish-unknown-error";
import { CountBound, CountedCause } from "./retention-sweep";
import { SweepRefusedReason } from "./sweep-refused-error";
import { SettingValue } from "./topology-store";

export interface TopicObservation {
	readonly name: string;
}

export interface SubscriptionObservation {
	readonly topic: string;
	readonly namespace: string;
	readonly name: string;
	readonly delivery: DeliveryMode;
	readonly instanceId?: string;
}

export type DeliveryStage =
	| "delivery"
	| "envelope"
	| "decode"
	| "handler"
	| "admission"
	| "park"
	| "drop"
	| "nack"
	| "extend"
	| "ack";
export interface DeliveryObservation {
	readonly topic: string;
	readonly id: string;
	readonly deliveryCount: number;
	readonly stage?: DeliveryStage;
	readonly handlerInvoked?: boolean;
	readonly instanceId?: string;
}

export interface FailureObservation {
	readonly name: string;
	readonly message: string;
	readonly stack?: string;
}

export interface PublishFailureObservation extends FailureObservation {
	readonly reason:
		PublishRefusedReason | PublishRejectedReason | PublishUnknownReason;
	readonly cause?: FailureObservation;
}

export interface SweepFailureObservation extends FailureObservation {
	readonly reason?: SweepRefusedReason;
}

export interface SubscriptionEndObservation {
	readonly reason: ConsumerFailure["reason"];
	readonly topic?: string;
	readonly subscription?: string;
	readonly namespace?: string;
	readonly delivery?: DeliveryMode;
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
	/** The subscription ended without a stop request. Once the instance has started, the others keep running; an end during `start()` fails the start, which stops the others. The event carries a cause when the end had one, and `status()` shows it ended with the same cause. */
	subscriptionEnded?(event: SubscriptionEndObservation): void;
	topologyDrift?(drift: TopologyDriftObservation): void;
	topologyRereadFailed?(failure: TopologyRereadFailureObservation): void;
	/** A read of the subscription failed without ending it, or the broker refused to end a waiting read as the consumer stopped. */
	readFailed?(sub: SubscriptionObservation, error: FailureObservation): void;
	/** A step of the retention sweep on the topic failed, and runs again at its next turn, except a step refused for permission, which this instance skips until it restarts. */
	sweepFailed?(topic: TopicObservation, error: SweepFailureObservation): void;
	/** A sweep added the count to the subscription's gap totals. The totals `status()` reports are authoritative, and this report is best-effort. */
	gap?(gap: GapObservation): void;
	/** A sweep removed the subscription's parked messages past its parking age and added them to its expired parked totals, which `status()` reports authoritatively. */
	parkedExpired?(expiry: ParkedExpiryObservation): void;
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
		error: FailureObservation,
	): void;
	/** A settlement of the delivery failed: its acknowledgement, its hand-back (`stage: "nack"`) or the extension of its lease (`stage: "extend"`). */
	ackFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void;
	parked(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		cause: ParkingCause,
	): void;
	/** A broadcast delivery that cannot run again was acknowledged without running further, since broadcast has no parking. `status()` counts it. */
	dropped?(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		cause: DropCause,
	): void;
	/** The delivery stays pending, and a later delivery of it parks it. */
	parkFailed(
		sub: SubscriptionObservation,
		msg: DeliveryObservation,
		error: FailureObservation,
	): void;
}
