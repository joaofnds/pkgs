import { ParkingCause } from "../domain/dead-letter";
import { DropCause } from "../domain/drop-cause";
import { EventId } from "../domain/event-id";
import { observeSafely } from "../mechanism/observe-safely";
import { DeliveredMessage } from "../ports/consumer";
import { observeFailure } from "../ports/observe-failure";
import {
	DeliveryObservation,
	DeliveryStage,
	Probe,
	SubscriptionObservation,
} from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";
import { AttemptFailure } from "./attempt-failure";

export interface ObservedDelivery {
	readonly identity: SubscriptionObservation;
	readonly msg: DeliveredMessage;
}

export class DeliveryProbe {
	private readonly identity: SubscriptionObservation;
	private readonly msg: DeliveredMessage;
	private event?: EventId;
	private attempt: number;
	private invoked = false;

	constructor(
		private readonly delegate: Probe,
		{ identity, msg }: ObservedDelivery,
	) {
		this.identity = identity;
		this.msg = msg;
		this.attempt = msg.deliveryCount;
	}

	eventRead(event: EventId): void {
		this.event = event;
	}

	handlerInvoked(attempt: number): void {
		this.attempt = attempt;
		this.invoked = true;
	}

	handled(timing: ProcessingTiming): void {
		observeSafely(() =>
			this.delegate.handled(
				this.identity,
				this.observed("ack"),
				Object.freeze({
					handlerDurationMs: timing.handlerDurationMs,
					endToEndLatencyMs: timing.endToEndLatencyMs,
				}),
			),
		);
	}

	failed({ stage, cause, handlerDurationMs }: AttemptFailure): void {
		observeSafely(() =>
			this.delegate.failed(
				this.identity,
				this.observed(stage),
				Object.freeze({ ...observeFailure(cause), handlerDurationMs }),
			),
		);
	}

	ackFailed(error: unknown): void {
		observeSafely(() =>
			this.delegate.ackFailed(
				this.identity,
				this.observed("ack"),
				observeFailure(error),
			),
		);
	}

	handBackFailed(error: unknown): void {
		observeSafely(() =>
			this.delegate.handBackFailed(
				this.identity,
				this.observed("nack"),
				observeFailure(error),
			),
		);
	}

	leaseExtensionFailed(error: unknown): void {
		observeSafely(() =>
			this.delegate.leaseExtensionFailed(
				this.identity,
				this.observed("extend"),
				observeFailure(error),
			),
		);
	}

	parked(cause: ParkingCause): void {
		observeSafely(() =>
			this.delegate.parked(this.identity, this.observed("park"), cause),
		);
	}

	parkFailed(error: unknown): void {
		observeSafely(() =>
			this.delegate.parkFailed(
				this.identity,
				this.observed("park"),
				observeFailure(error),
			),
		);
	}

	dropped(cause: DropCause): void {
		observeSafely(() =>
			this.delegate.dropped(this.identity, this.observed("drop"), cause),
		);
	}

	private observed(stage: DeliveryStage): DeliveryObservation {
		return Object.freeze({
			topic: this.msg.topic.name,
			messageId: this.msg.id,
			eventId: this.event?.value,
			producer: this.event?.producer,
			deliveryCount: this.attempt,
			stage,
			handlerInvoked: this.invoked,
			instanceId: this.msg.instanceId,
		});
	}
}
