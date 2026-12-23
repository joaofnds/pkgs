import { Pull } from "../nats-consumer";
import { JetStreamDelivery } from "../nats-delivered-message";

/** Brings one delivery once it arrives. */
export class ArrivingPull implements Pull {
	constructor(private readonly arrival: Promise<JetStreamDelivery>) {}

	async *[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		yield await this.arrival;
	}

	stop(): void {}
}
