import { JetStreamDelivery } from "../nats-delivered-message";
import { Pull } from "../pull-source";

export class StubArrivingPull implements Pull {
	constructor(private readonly arrival: Promise<JetStreamDelivery>) {}

	async *[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		yield await this.arrival;
	}

	drain(): void {}

	stop(): void {}
}
