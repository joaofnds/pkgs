import { DeliveryMode } from "../domain/delivery-mode";
import { Envelope } from "../domain/envelope";
import { Event } from "../domain/event";
import { PermanentFailure } from "../domain/permanent-failure";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { AttemptDelivery } from "./attempt-delivery";
import { AttemptServices } from "./attempt-services";
import { DeliveryProbe } from "./delivery-probe";
import { HandlerOutcome, UnhandledEvent } from "./handler-outcome";
import { HandlerRun } from "./handler-run";
import { LeaseExtender } from "./lease-extender";

type HandlerEnding = { readonly status: "returned" } | UnhandledEvent;

/** Runs a subscription's handler on an event, and tells how the run ended instead of rejecting. */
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

		this.probe.handlerInvoked();
		const ending = await this.endingOf(event, run);

		run.end();

		if (ending.status === "cut") return ending;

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

	private async endingOf(
		event: Event,
		run: HandlerRun,
	): Promise<HandlerEnding> {
		const handling = this.handle(event, run.signal);
		const ending = await Promise.race([handling, run.cut]);

		if (
			ending.status === "cut" &&
			this.delivery.sub.delivery === DeliveryMode.Competing
		)
			void this.reportLateSuccess(handling);

		return ending;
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

	private async reportLateSuccess(
		handling: Promise<HandlerEnding>,
	): Promise<void> {
		const { status } = await handling;
		if (status !== "returned") return;

		this.probe.settlementFailed(
			new SettlementUnconfirmedError(this.delivery.cutoff.reason),
			"ack",
		);
	}
}
