import { Envelope } from "../domain/envelope";
import { Event } from "../domain/event";
import { PermanentFailure } from "../domain/permanent-failure";
import { AttemptDelivery } from "./attempt-delivery";
import { AttemptFailure } from "./attempt-failure";
import { AttemptServices } from "./attempt-services";
import { DeliveryProbe } from "./delivery-probe";
import { HandlerEnding, HandlerOutcome } from "./handler-outcome";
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
		let decoded: unknown;
		try {
			decoded = this.services.codec.decode(envelope.payload);
		} catch (cause) {
			return { status: "undecodable", failure: { stage: "decode", cause } };
		}

		let payload: unknown;
		try {
			payload = this.delivery.sub.parse(decoded);
		} catch (cause) {
			return { status: "permanent", failure: { stage: "parse", cause } };
		}

		const event = new Event({
			topic: this.delivery.msg.topic,
			payload,
			id: envelope.id,
			deliveryCount: attempt,
			dispatchedAt: new Date(envelope.dispatchedAt.getTime()),
		});

		return this.invoke(event, envelope.dispatchedAt.getTime());
	}

	private async invoke(
		event: Event,
		dispatchedAtMs: number,
	): Promise<HandlerOutcome> {
		const startMs = this.services.clock.monotonicNow();
		const run = new HandlerRun(
			this.delivery,
			this.services.clock,
			this.extension,
		);

		this.probe.handlerInvoked(event.deliveryCount);

		const handling = this.handle(event, run.signal);
		const ending = await run.ended(handling);
		const handlerDurationMs = this.services.clock.monotonicNow() - startMs;

		if (ending.status === "returned") {
			const endToEndLatencyMs =
				this.services.clock.now().getTime() - dispatchedAtMs;

			return {
				status: "handled",
				timing: { handlerDurationMs, endToEndLatencyMs },
			};
		}

		const failure: AttemptFailure = {
			stage: "handler",
			cause: ending.cause,
			handlerDurationMs,
		};

		if (ending.status === "cut") return { status: "cut", failure, handling };

		return { status: ending.status, failure };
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
