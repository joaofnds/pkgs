import { Pull } from "../nats-consumer";
import { JetStreamDelivery } from "../nats-delivered-message";

export class ArrivingPull implements Pull {
	constructor(private readonly arrival: Promise<JetStreamDelivery>) {}

	async *[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		yield await this.arrival;
	}

	stop(): void {}
}
