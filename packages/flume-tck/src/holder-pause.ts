import { Broker, DeliveredMessage, Hold } from "@joaofnds/flume";
import { altered } from "./altered";
import { Collector } from "./collector";
import { DeliveryAlteredBroker } from "./delivery-altered-broker";

export class HolderPause {
	readonly extensions: Collector<Hold>;
	readonly handBacks: Collector<Hold>;
	readonly parks: Collector<Hold>;
	readonly deliveries: Collector<number>;
	private readonly resumed = Promise.withResolvers<void>();

	constructor(records: {
		readonly extensions: Collector<Hold>;
		readonly handBacks: Collector<Hold>;
		readonly parks: Collector<Hold>;
		readonly deliveries: Collector<number>;
	}) {
		this.extensions = records.extensions;
		this.handBacks = records.handBacks;
		this.parks = records.parks;
		this.deliveries = records.deliveries;
	}

	resume(): void {
		this.resumed.resolve();
	}

	broker(inner: Broker): Broker {
		return new DeliveryAlteredBroker(inner, (msg) => this.paused(msg));
	}

	private paused(msg: DeliveredMessage): DeliveredMessage {
		this.deliveries.add(msg.deliveryCount);
		return altered(msg, {
			extend: async () => {
				await this.resumed.promise;

				const hold = await msg.extend();

				this.extensions.add(hold);

				return hold;
			},
			nack: async (delayMs) => {
				const hold = await msg.nack(delayMs);

				this.handBacks.add(hold);

				return hold;
			},
			park: async (frame, signal) => {
				const hold = await msg.park(frame, signal);

				this.parks.add(hold);

				return hold;
			},
		});
	}
}
