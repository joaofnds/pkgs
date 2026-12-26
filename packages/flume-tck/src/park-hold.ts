import { altered, TappedBroker } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

import { Collector } from "./collector";

export class ParkHold {
	private readonly released = Promise.withResolvers<void>();

	constructor(readonly held: Collector<string>) {}

	release(): void {
		this.released.resolve();
	}

	broker(inner: Broker): Broker {
		return new TappedBroker(inner, {
			delivered: (_sub, msg) =>
				altered(msg, {
					park: async (frame, signal) => {
						this.held.add(msg.id);
						await this.released.promise;

						return msg.park(frame, signal);
					},
				}),
		});
	}
}
