import { ParkingSource } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { Envelope } from "../domain/envelope";
import { expiresBeforeRetry } from "../domain/retention-deadline";
import { retryDelayMs } from "../domain/retry-policy";
import { UnsupportedEnvelopeVersionError } from "../domain/unsupported-envelope-version-error";
import { DeliveryStage } from "../ports/probe";
import { AttemptDelivery } from "./attempt-delivery";
import { AttemptServices } from "./attempt-services";
import { BroadcastEnding } from "./broadcast-ending";
import { CompetingEnding } from "./competing-ending";
import { DeliveryEnding } from "./delivery-ending";
import { DeliveryProbe } from "./delivery-probe";
import { DeliverySettlement } from "./delivery-settlement";
import { HandlerCall } from "./handler-call";
import { LeaseExtender } from "./lease-extender";

export class WorkerAttempt {
	private readonly probe: DeliveryProbe;
	private readonly settlement: DeliverySettlement;
	private readonly ending: DeliveryEnding;
	private readonly call: HandlerCall;

	constructor(
		private readonly delivery: AttemptDelivery,
		private readonly services: AttemptServices,
	) {
		const probe = services.probe.delivery(delivery);
		const extension = new LeaseExtender({
			lastCopy: delivery.lastCopy,
			lease: delivery.terms,
			clock: services.clock,
			refused: (cause) => probe.leaseExtensionFailed(cause),
		});
		const settlement = new DeliverySettlement(
			delivery,
			services,
			extension,
			probe,
		);

		this.probe = probe;
		this.settlement = settlement;
		this.ending =
			delivery.sub.delivery === DeliveryMode.Broadcast
				? new BroadcastEnding({
						delivery,
						clock: services.clock,
						extension,
						settlement,
						probe,
					})
				: new CompetingEnding(settlement, probe);
		this.call = new HandlerCall(delivery, services, extension, probe);
	}

	async process(): Promise<void> {
		const { msg, terms } = this.delivery;

		if (msg.invalidFrame) return this.giveUpUnreadable(msg.invalidFrame.cause);

		let envelope: Envelope;
		try {
			envelope = Envelope.parse(msg.body);
		} catch (cause) {
			return this.giveUpUnreadable(cause);
		}

		this.probe.eventRead(envelope.id);

		if (terms.retry.pastLimit(msg.deliveryCount)) {
			return this.ending.giveUp({ cause: "delivery-limit" });
		}

		return this.run(envelope, msg.deliveryCount);
	}

	private async run(envelope: Envelope, attempt: number): Promise<void> {
		const outcome = await this.call.run(envelope, attempt);
		switch (outcome.status) {
			case "handled":
				if (await this.settlement.acknowledge()) {
					this.probe.handled(outcome.timing);
				}

				return;
			case "undecodable":
				return this.giveUp(outcome.cause, "decode", {
					cause: "codec-failure",
				});
			case "cut":
				return this.ending.release(outcome);
			case "permanent":
				return this.giveUp(outcome.cause, "handler", {
					cause: "permanent-failure",
				});
			case "failed":
				return this.retry(outcome.cause, envelope, attempt);
		}
	}

	private async retry(
		cause: unknown,
		envelope: Envelope,
		attempt: number,
	): Promise<void> {
		if (this.delivery.terms.retry.exhaustedBy(attempt)) {
			return this.giveUp(cause, "handler", { cause: "exhausted" });
		}

		const delayMs = retryDelayMs({
			deliveryCount: attempt,
			leaseMs: this.delivery.terms.leaseMs,
			jitter: this.services.random.fraction(),
		});
		const expiresFirst = expiresBeforeRetry({
			remainingMs: this.remainingMs(),
			retryDelayMs: delayMs,
			leaseMs: this.delivery.terms.leaseMs,
		});

		if (expiresFirst) {
			return this.giveUp(cause, "handler", { cause: "retention-deadline" });
		}

		const ending = await this.ending.retry(cause, delayMs);
		if (ending === "run-again") {
			return this.run(envelope, attempt + 1);
		}
	}

	private remainingMs(): number {
		const { msg, terms } = this.delivery;

		if (msg.route === "redrive") return Number.POSITIVE_INFINITY;

		return this.services.serverClock.remainingMs(
			msg.storedAtServerMs + terms.maxAgeMs,
		);
	}

	private giveUp(
		cause: unknown,
		stage: DeliveryStage,
		source: ParkingSource,
	): Promise<void> {
		this.probe.failed(cause, stage);
		return this.ending.giveUp(source);
	}

	private giveUpUnreadable(cause: unknown): Promise<void> {
		const unsupported = cause instanceof UnsupportedEnvelopeVersionError;
		return this.giveUp(cause, "envelope", {
			cause: unsupported ? "unsupported-envelope-version" : "invalid-envelope",
			messageId: this.delivery.msg.id,
			size: this.delivery.msg.body.byteLength,
		});
	}
}
