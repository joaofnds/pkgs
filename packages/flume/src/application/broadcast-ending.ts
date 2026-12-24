import { ParkingSource } from "../domain/dead-letter";
import { pause } from "../mechanism/pause";
import { Clock } from "../ports/clock";
import { AttemptDelivery } from "./attempt-delivery";
import { DeliveryEnding, RetryOutcome } from "./delivery-ending";
import { DeliveryProbe } from "./delivery-probe";
import { DeliverySettlement } from "./delivery-settlement";
import { HandlerCut } from "./handler-outcome";
import { LeaseExtender } from "./lease-extender";

export interface BroadcastEndingOptions {
	readonly delivery: AttemptDelivery;
	readonly clock: Clock;
	readonly extension: LeaseExtender;
	readonly settlement: DeliverySettlement;
	readonly probe: DeliveryProbe;
}

export class BroadcastEnding implements DeliveryEnding {
	constructor(private readonly options: BroadcastEndingOptions) {}

	async retry(cause: unknown, delayMs: number): Promise<RetryOutcome> {
		const { delivery, clock, extension, settlement, probe } = this.options;
		const { signal, cutoff } = delivery;

		probe.failed(cause, "handler");

		await extension.whileHeld(() =>
			pause(delayMs, { clock, signals: [signal, cutoff] }),
		);

		if (!signal.aborted && !cutoff.aborted) return "run-again";

		await settlement.drop("stopped");

		return "ended";
	}

	giveUp({ cause }: ParkingSource): Promise<void> {
		return this.options.settlement.drop(cause);
	}

	release({ cause }: HandlerCut): Promise<void> {
		const { settlement, probe } = this.options;

		probe.failed(cause, "handler");

		return settlement.drop("stopped");
	}
}
