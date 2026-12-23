import { Broker } from "@joaofnds/flume";
import { altered } from "./altered";
import { Collector } from "./collector";
import { PausedBroker } from "./paused-broker";

/**
 * Holds back every park of one instance until `release()`, the way a slow
 * parking write keeps its delivery's slot busy, and records the id of each
 * delivery whose park it holds.
 */
export class ParkHold {
	private readonly released = Promise.withResolvers<void>();

	constructor(readonly held: Collector<string>) {}

	release(): void {
		this.released.resolve();
	}

	broker(inner: Broker): Broker {
		return new PausedBroker(inner, (msg) =>
			altered(msg, {
				park: async (destination, frame, signal) => {
					this.held.add(msg.id);
					await this.released.promise;

					return msg.park(destination, frame, signal);
				},
			}),
		);
	}
}
