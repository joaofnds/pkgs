import { JetStreamDelivery } from "../nats-delivered-message";
import { Pull } from "../pull-source";

export class StubInTransitPull implements Pull {
	private readonly arrived =
		Promise.withResolvers<readonly JetStreamDelivery[]>();

	constructor(private readonly delivery: JetStreamDelivery) {}

	async *[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		yield* await this.arrived.promise;
	}

	drain(): void {
		this.arrived.resolve([this.delivery]);
	}

	stop(): void {
		this.arrived.resolve([]);
	}
}
