import { ParkingSource } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { Envelope } from "../domain/envelope";
import { InvalidDeliveryError } from "../domain/invalid-delivery-error";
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
import { requireRoute } from "./require-route";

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

		try {
			requireRoute(this.delivery);
		} catch (cause) {
			this.probe.failed(cause, "delivery");
			throw cause;
		}

		if (!Number.isSafeInteger(msg.deliveryCount) || msg.deliveryCount < 1)
			return this.settlement.handBack({
				cause: new InvalidDeliveryError({
					field: "count",
					requirement: "a positive safe integer",
				}),
				stage: "delivery",
			});

		if (msg.invalidFrame)
			return this.giveUpUnreadable(msg.invalidFrame.cause, "envelope");

		let envelope: Envelope;
		try {
			envelope = Envelope.parse(msg.body);
		} catch (cause) {
			return this.giveUpUnreadable(cause, "envelope");
		}

		if (terms.retry.pastLimit(msg.deliveryCount))
			return this.ending.giveUp({ cause: "delivery-limit" });

		return this.run(envelope, msg.deliveryCount);
	}

	private async run(envelope: Envelope, attempt: number): Promise<void> {
		const outcome = await this.call.run(envelope, attempt);

		switch (outcome.status) {
			case "handled":
				if (await this.settlement.acknowledge())
					this.probe.handled(outcome.timing);

				return;
			case "not-admitted":
				this.probe.failed(outcome.cause, "admission");
				throw outcome.cause;
			case "undecodable":
				return this.giveUpUnreadable(outcome.cause, "decode");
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
		const { terms } = this.delivery;

		if (terms.retry.exhaustedBy(attempt))
			return this.giveUp(cause, "handler", { cause: "exhausted" });

		const delayMs = retryDelayMs({
			deliveryCount: attempt,
			leaseMs: terms.leaseMs,
			jitter: this.services.random.fraction(),
		});
		const expiresFirst = expiresBeforeRetry({
			remainingMs: this.remainingMs(),
			retryDelayMs: delayMs,
			leaseMs: terms.leaseMs,
		});

		if (expiresFirst)
			return this.giveUp(cause, "handler", { cause: "retention-deadline" });

		if ((await this.ending.retry(cause, delayMs)) === "run-again")
			return this.run(envelope, attempt + 1);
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

	private giveUpUnreadable(
		cause: unknown,
		stage: "envelope" | "decode",
	): Promise<void> {
		const unsupported = cause instanceof UnsupportedEnvelopeVersionError;

		return this.giveUp(cause, stage, {
			cause: unsupported ? "unsupported-envelope-version" : "invalid-envelope",
			brokerId: this.delivery.msg.id,
		});
	}
}
