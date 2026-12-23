import { ParkingCause } from "../domain/dead-letter";
import { DropCause } from "../domain/drop-cause";
import { Subscription } from "../domain/subscription";
import { observeSafely } from "../mechanism/observe-safely";
import { DeliveredMessage } from "../ports/consumer";
import { observeFailure } from "../ports/observe-failure";
import { DeliveryObservation, DeliveryStage, Probe } from "../ports/probe";
import { ProcessingTiming } from "../ports/processing-timing";
import { observeSubscription } from "./observe-subscription";

export interface ObservedDelivery {
	readonly sub: Subscription;
	readonly msg: DeliveredMessage;
}

export class DeliveryProbe {
	private readonly sub: Subscription;
	private readonly msg: DeliveredMessage;
	private attempt: number;
	private invoked = false;

	constructor(
		private readonly delegate: Probe,
		{ sub, msg }: ObservedDelivery,
	) {
		this.sub = sub;
		this.msg = msg;
		this.attempt = msg.deliveryCount;
	}

	handlerInvoked(attempt: number): void {
		this.attempt = attempt;
		this.invoked = true;
	}

	handled(timing: ProcessingTiming): void {
		observeSafely(() =>
			this.delegate.handled(
				observeSubscription(this.sub),
				this.observed("ack"),
				Object.freeze({
					handlerDurationMs: timing.handlerDurationMs,
					endToEndLatencyMs: timing.endToEndLatencyMs,
				}),
			),
		);
	}

	failed(error: unknown, stage: DeliveryStage): void {
		observeSafely(() =>
			this.delegate.failed(
				observeSubscription(this.sub),
				this.observed(stage),
				observeFailure(error),
			),
		);
	}

	ackFailed(error: unknown): void {
		observeSafely(() =>
			this.delegate.ackFailed(
				observeSubscription(this.sub),
				this.observed("ack"),
				observeFailure(error),
			),
		);
	}

	handBackFailed(error: unknown): void {
		observeSafely(() =>
			this.delegate.handBackFailed(
				observeSubscription(this.sub),
				this.observed("nack"),
				observeFailure(error),
			),
		);
	}

	leaseExtensionFailed(error: unknown): void {
		observeSafely(() =>
			this.delegate.leaseExtensionFailed(
				observeSubscription(this.sub),
				this.observed("extend"),
				observeFailure(error),
			),
		);
	}

	parked(cause: ParkingCause): void {
		observeSafely(() =>
			this.delegate.parked(
				observeSubscription(this.sub),
				this.observed("park"),
				cause,
			),
		);
	}

	parkFailed(error: unknown): void {
		observeSafely(() =>
			this.delegate.parkFailed(
				observeSubscription(this.sub),
				this.observed("park"),
				observeFailure(error),
			),
		);
	}

	dropped(cause: DropCause): void {
		observeSafely(() =>
			this.delegate.dropped(
				observeSubscription(this.sub),
				this.observed("drop"),
				cause,
			),
		);
	}

	private observed(stage: DeliveryStage): DeliveryObservation {
		const { msg } = this;

		return Object.freeze({
			topic: msg.topic.name,
			id: msg.id,
			deliveryCount: this.attempt,
			stage,
			handlerInvoked: this.invoked,
			instanceId: msg.instanceId,
		});
	}
}
