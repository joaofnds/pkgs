import { BrokerFactory, Clock } from "@joaofnds/flume";

import { elapsed } from "../src/elapsed";
import { TappedBroker } from "../src/tapped-broker";

const HELD_MS = 200;

export class LateDeliveries {
	running = 0;
	private delivered = 0;
	private readonly held: Promise<void>;

	constructor(
		private readonly factory: BrokerFactory,
		clock: Clock,
	) {
		this.held = elapsed(HELD_MS, clock);
	}

	readonly broker: BrokerFactory = (instance) =>
		new TappedBroker(this.factory(instance), {
			handling: (_message, handle) => this.late(handle),
		});

	private async late(handle: () => Promise<void>): Promise<void> {
		this.delivered += 1;

		if (this.delivered > 1) await this.held;

		this.running += 1;
		try {
			await handle();
		} finally {
			this.running -= 1;
		}
	}
}
