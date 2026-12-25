import { DeadLetter, ParkingCause, ParkingSource } from "../domain/dead-letter";
import { DropCause } from "../domain/drop-cause";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { acknowledge } from "./acknowledge";
import { AttemptDelivery } from "./attempt-delivery";
import { AttemptServices } from "./attempt-services";
import { DeliveryProbe } from "./delivery-probe";
import { LeaseExtender } from "./lease-extender";

export class DeliverySettlement {
	constructor(
		private readonly delivery: AttemptDelivery,
		private readonly services: AttemptServices,
		private readonly extension: LeaseExtender,
		private readonly probe: DeliveryProbe,
	) {}

	async acknowledge(): Promise<boolean> {
		const { lastCopy, terms, signal, cutoff } = this.delivery;
		const { clock, random } = this.services;

		try {
			this.requireRunning();

			await acknowledge(lastCopy, {
				leaseMs: terms.leaseMs,
				clock,
				random,
				signals: [signal, cutoff],
			});

			return true;
		} catch (cause) {
			this.probe.ackFailed(cause);
			return false;
		}
	}

	async handBack(cause: unknown, delayMs: number): Promise<void> {
		try {
			this.requireRunning();
			await this.delivery.msg.nack(delayMs);
		} catch (refusal) {
			this.probe.handBackFailed(refusal);
			throw refusal;
		} finally {
			this.probe.failed(cause, "handler");
		}
	}

	async drop(cause: ParkingCause): Promise<void> {
		const acknowledged = await this.acknowledge();
		if (acknowledged) this.reportDropped(cause);
	}

	dropWithPosition(): void {
		this.reportDropped("stopped");
	}

	async park(source: ParkingSource): Promise<void> {
		const { sub, msg, signal, cutoff } = this.delivery;
		try {
			const frame = new DeadLetter({
				body: msg.body,
				details: {
					source,
					destination: sub,
					deliveryCount: msg.deliveryCount,
					parkedAt: this.services.clock.now(),
				},
			}).toBytes();

			this.requireRunning();

			const hold = await this.extension.whileHeld(() =>
				msg.park(frame, AbortSignal.any([signal, cutoff])),
			);

			if (hold === "held") this.probe.parked(source.cause);
		} catch (cause) {
			this.probe.parkFailed(cause);
			throw cause;
		}
	}

	private reportDropped(cause: DropCause): void {
		this.delivery.dropped();
		this.probe.dropped(cause);
	}

	private requireRunning(): void {
		if (this.delivery.signal.aborted) {
			throw new SettlementUnconfirmedError(this.delivery.signal.reason);
		}
	}
}
