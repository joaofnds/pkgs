import { DeadLetter, ParkingSource } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { DropCause } from "../domain/drop-cause";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { acknowledge } from "./acknowledge";
import { AttemptDelivery } from "./attempt-delivery";
import { AttemptServices } from "./attempt-services";
import { DeliveryProbe } from "./delivery-probe";
import { LeaseExtender } from "./lease-extender";

/** Settles one delivery with its broker, and reports each settlement. */
export class DeliverySettlement {
	constructor(
		private readonly delivery: AttemptDelivery,
		private readonly services: AttemptServices,
		private readonly extension: LeaseExtender,
		private readonly probe: DeliveryProbe,
	) {}

	/** Whether the broker confirmed the acknowledgement. */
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
			this.probe.settlementFailed(cause, "ack");

			return false;
		}
	}

	async handBack(delayMs?: number): Promise<void> {
		try {
			this.requireRunning();
			await this.delivery.msg.nack(delayMs);
		} catch (cause) {
			this.probe.settlementFailed(cause, "nack");
			throw cause;
		}
	}

	/** Parks a delivery that runs no more, or drops a broadcast one, which has no parking. */
	async parkOrDrop(source: ParkingSource): Promise<void> {
		if (this.delivery.sub.delivery === DeliveryMode.Broadcast)
			return this.drop(source.cause);

		return this.park(source);
	}

	async drop(cause: DropCause): Promise<void> {
		if (!(await this.acknowledge())) return;

		this.delivery.dropped();
		this.probe.dropped(cause);
	}

	private async park(source: ParkingSource): Promise<void> {
		const { sub, msg, signal, cutoff } = this.delivery;
		const destination = sub.parkingAddress();

		try {
			const frame = new DeadLetter({
				body: msg.body,
				details: {
					source,
					destination,
					deliveryCount: msg.deliveryCount,
					parkedAt: this.services.clock.now(),
				},
			}).toBytes();

			this.requireRunning();
			const hold = await this.extension.whileHeld(() =>
				msg.park(destination, frame, AbortSignal.any([signal, cutoff])),
			);

			if (hold === "held") this.probe.parked(source.cause);
		} catch (cause) {
			this.probe.parkFailed(cause);
			throw cause;
		}
	}

	private requireRunning(): void {
		const { signal } = this.delivery;

		if (signal.aborted) throw new SettlementUnconfirmedError(signal.reason);
	}
}
