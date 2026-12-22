import { BrokerFactory, Clock } from "@joaofnds/flume";
import { elapsed } from "../src/elapsed";

const HELD_MS = 200;

/** Delivers the first message at once and holds every other until some time has passed, counting the deliveries flume has under way. */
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

	readonly broker: BrokerFactory = (instance) => {
		const broker = this.factory(instance);
		const prepare = broker.prepare.bind(broker);
		broker.prepare = (sub, terms, deliver, signal) =>
			prepare(
				sub,
				terms,
				async (message) => {
					this.delivered += 1;
					if (this.delivered > 1) await this.held;

					this.running += 1;
					try {
						await deliver(message);
					} finally {
						this.running -= 1;
					}
				},
				signal,
			);
		return broker;
	};
}
