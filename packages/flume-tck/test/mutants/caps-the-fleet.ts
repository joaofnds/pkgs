import {
	Broker,
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";
import { FleetSeats } from "./fleet-seats";

export class CapsTheFleet extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly seats: FleetSeats,
	) {
		super(inner);
	}

	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			terms,
			async (msg) => {
				await this.seats.take();
				try {
					await deliver(msg);
				} finally {
					this.seats.free();
				}
			},
			signal,
		);
	}
}
