import {
	Broker,
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class FleetSeats {
	private taken = 0;
	private readonly waiting: (() => void)[] = [];

	constructor(private readonly seats: number) {}

	async take(): Promise<void> {
		if (this.taken < this.seats) {
			this.taken += 1;
			return;
		}

		const seated = Promise.withResolvers<void>();
		this.waiting.push(seated.resolve);
		await seated.promise;
	}

	free(): void {
		const next = this.waiting.shift();
		if (next) next();
		else this.taken -= 1;
	}
}

export class CapsTheFleet extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly seats: FleetSeats,
	) {
		super(inner);
	}

	override prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			lease,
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
