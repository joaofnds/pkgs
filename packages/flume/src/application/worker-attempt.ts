import { ParkingSource } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { Envelope } from "../domain/envelope";
import { InvalidDeliveryError } from "../domain/invalid-delivery-error";
import { meetsRetentionDeadline } from "../domain/retention-deadline";
import { retryDelayMs } from "../domain/retry-policy";
import { UnsupportedEnvelopeVersionError } from "../domain/unsupported-envelope-version-error";
import { pause } from "../mechanism/pause";
import { DeliveryStage } from "../ports/probe";
import { AttemptDelivery } from "./attempt-delivery";
import { AttemptServices } from "./attempt-services";
import { DeliveryProbe } from "./delivery-probe";
import { DeliverySettlement } from "./delivery-settlement";
import { HandlerCall } from "./handler-call";
import { LeaseExtender } from "./lease-extender";
import { requireRoute } from "./require-route";

/** Runs one delivery's handler and settles the delivery by how that went. */
export class WorkerAttempt {
	private readonly probe: DeliveryProbe;
	private readonly extension: LeaseExtender;
	private readonly settlement: DeliverySettlement;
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
			refused: (cause) => probe.settlementFailed(cause, "extend"),
		});

		this.probe = probe;
		this.extension = extension;
		this.settlement = new DeliverySettlement(
			delivery,
			services,
			extension,
			probe,
		);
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
			return this.handBack(
				new InvalidDeliveryError({
					field: "count",
					requirement: "a positive safe integer",
				}),
				"delivery",
			);

		if (msg.invalidFrame)
			return this.giveUpUnreadable(msg.invalidFrame.cause, "envelope");

		let envelope: Envelope;
		try {
			envelope = Envelope.parse(msg.body);
		} catch (cause) {
			return this.giveUpUnreadable(cause, "envelope");
		}

		if (terms.retry.pastLimit(msg.deliveryCount))
			return this.settlement.parkOrDrop({ cause: "delivery-limit" });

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
				return this.release(outcome.cause);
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
		const { sub, terms } = this.delivery;

		if (terms.retry.exhaustedBy(attempt))
			return this.giveUp(cause, "handler", { cause: "exhausted" });

		const delayMs = retryDelayMs({
			deliveryCount: attempt,
			leaseMs: terms.leaseMs,
			jitter: this.services.random.fraction(),
		});
		const expiresFirst = meetsRetentionDeadline({
			remainingMs: this.remainingMs(),
			retryDelayMs: delayMs,
			leaseMs: terms.leaseMs,
		});

		if (expiresFirst)
			return this.giveUp(cause, "handler", { cause: "retention-deadline" });

		if (sub.delivery === DeliveryMode.Competing)
			return this.handBack(cause, "handler", delayMs);

		this.probe.failed(cause, "handler");

		return this.runAgainAfter(delayMs, envelope, attempt + 1);
	}

	/** The time the message has left before its topic's age removes it, which a redriven message no longer has. */
	private remainingMs(): number {
		const { msg, terms } = this.delivery;

		if (msg.route === "redrive") return Number.POSITIVE_INFINITY;

		return msg.storedAtMs + terms.maxAgeMs - this.services.serverClock.nowMs();
	}

	/** Runs a broadcast event again in place, since no other instance reads its delivery. */
	private async runAgainAfter(
		delayMs: number,
		envelope: Envelope,
		attempt: number,
	): Promise<void> {
		const { signal, cutoff } = this.delivery;

		await this.extension.whileHeld(() =>
			pause(delayMs, {
				clock: this.services.clock,
				signals: [signal, cutoff],
			}),
		);
		if (cutoff.aborted) return this.settlement.drop("stopped");

		return this.run(envelope, attempt);
	}

	private async release(cause: unknown): Promise<void> {
		if (this.delivery.sub.delivery === DeliveryMode.Competing)
			return this.handBack(cause, "handler");

		this.probe.failed(cause, "handler");

		return this.settlement.drop("stopped");
	}

	private async handBack(
		cause: unknown,
		stage: DeliveryStage,
		delayMs?: number,
	): Promise<void> {
		try {
			await this.settlement.handBack(delayMs);
		} finally {
			this.probe.failed(cause, stage);
		}
	}

	private giveUp(
		cause: unknown,
		stage: DeliveryStage,
		source: ParkingSource,
	): Promise<void> {
		this.probe.failed(cause, stage);

		return this.settlement.parkOrDrop(source);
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
