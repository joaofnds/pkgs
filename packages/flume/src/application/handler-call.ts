import { Envelope } from "../domain/envelope";
import { Event } from "../domain/event";
import { PermanentFailure } from "../domain/permanent-failure";
import { AttemptDelivery } from "./attempt-delivery";
import { AttemptServices } from "./attempt-services";
import { DeliveryProbe } from "./delivery-probe";
import {
	HandlerEnding,
	HandlerOutcome,
	UnhandledEvent,
} from "./handler-outcome";
import { HandlerRun } from "./handler-run";
import { LeaseExtender } from "./lease-extender";

export class HandlerCall {
	constructor(
		private readonly delivery: AttemptDelivery,
		private readonly services: AttemptServices,
		private readonly extension: LeaseExtender,
		private readonly probe: DeliveryProbe,
	) {}

	async run(envelope: Envelope, attempt: number): Promise<HandlerOutcome> {
		if (this.stopped) return this.notAdmitted();

		let event: Event;
		try {
			event = this.eventOf(envelope, attempt);
		} catch (cause) {
			return { status: "undecodable", cause };
		}

		if (this.stopped) return this.notAdmitted();

		return this.invoke(event, envelope.dispatchedAt.getTime());
	}

	private get stopped(): boolean {
		const { signal, cutoff } = this.delivery;

		return signal.aborted || cutoff.aborted;
	}

	private notAdmitted(): UnhandledEvent {
		const { signal, cutoff } = this.delivery;

		return {
			status: "not-admitted",
			cause: signal.aborted ? signal.reason : cutoff.reason,
		};
	}

	private eventOf(envelope: Envelope, attempt: number): Event {
		return new Event({
			topic: this.delivery.msg.topic,
			payload: this.services.codec.decode(envelope.payload),
			id: envelope.id.value,
			producer: envelope.id.producer,
			deliveryCount: attempt,
			dispatchedAt: new Date(envelope.dispatchedAt.getTime()),
		});
	}

	private async invoke(
		event: Event,
		dispatchedAtMs: number,
	): Promise<HandlerOutcome> {
		const { clock } = this.services;
		const startMs = clock.monotonicNow();
		const run = new HandlerRun(this.delivery, clock, this.extension);

		this.probe.handlerInvoked(event.deliveryCount);

		const handling = this.handle(event, run.signal);
		const ending = await Promise.race([handling, run.cut]);

		run.end();

		if (ending.status === "cut") return { ...ending, handling };

		if (run.pastDeadline) return { status: "failed", cause: run.pastDeadline };

		if (ending.status !== "returned") return ending;

		return {
			status: "handled",
			timing: {
				handlerDurationMs: clock.monotonicNow() - startMs,
				endToEndLatencyMs: clock.now().getTime() - dispatchedAtMs,
			},
		};
	}

	private async handle(
		event: Event,
		signal: AbortSignal,
	): Promise<HandlerEnding> {
		try {
			await this.delivery.sub.handler.handle(event, Object.freeze({ signal }));

			return { status: "returned" };
		} catch (cause) {
			const permanent = cause instanceof PermanentFailure;

			return { status: permanent ? "permanent" : "failed", cause };
		}
	}
}
