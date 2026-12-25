import { DeliveryMode } from "../domain/delivery-mode";
import { Envelope } from "../domain/envelope";
import { expiresBeforeRetry } from "../domain/retention-deadline";
import { retryDelayMs } from "../domain/retry-policy";
import { UnsupportedEnvelopeVersionError } from "../domain/unsupported-envelope-version-error";
import { ProcessingTiming } from "../ports/processing-timing";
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

		if (outcome.status === "handled") return this.finish(outcome.timing);

		this.probe.failed(outcome.failure);

		switch (outcome.status) {
			case "undecodable":
				return this.ending.giveUp({ cause: "codec-failure" });
			case "cut":
				return this.ending.release(outcome);
			case "permanent":
				return this.ending.giveUp({ cause: "permanent-failure" });
			case "failed":
				return this.retry(envelope, attempt);
		}
	}

	private async finish(timing: ProcessingTiming): Promise<void> {
		const acknowledged = await this.settlement.acknowledge();
		if (acknowledged) this.probe.handled(timing);
	}

	private async retry(envelope: Envelope, attempt: number): Promise<void> {
		if (this.delivery.terms.retry.exhaustedBy(attempt)) {
			return this.ending.giveUp({ cause: "exhausted" });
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
			return this.ending.giveUp({ cause: "retention-deadline" });
		}

		const ending = await this.ending.retry(delayMs);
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

	private giveUpUnreadable(cause: unknown): Promise<void> {
		this.probe.failed({ stage: "envelope", cause });

		const unsupported = cause instanceof UnsupportedEnvelopeVersionError;

		return this.ending.giveUp({
			cause: unsupported ? "unsupported-envelope-version" : "invalid-envelope",
			messageId: this.delivery.msg.id,
			size: this.delivery.msg.body.byteLength,
		});
	}
}
