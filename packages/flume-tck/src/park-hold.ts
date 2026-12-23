import { Broker } from "@joaofnds/flume";
import { altered } from "./altered";
import { Collector } from "./collector";
import { DeliveryAlteredBroker } from "./delivery-altered-broker";

export class ParkHold {
	private readonly released = Promise.withResolvers<void>();

	constructor(readonly held: Collector<string>) {}

	release(): void {
		this.released.resolve();
	}

	broker(inner: Broker): Broker {
		return new DeliveryAlteredBroker(inner, (msg) =>
			altered(msg, {
				park: async (frame, signal) => {
					this.held.add(msg.id);
					await this.released.promise;

					return msg.park(frame, signal);
				},
			}),
		);
	}
}
