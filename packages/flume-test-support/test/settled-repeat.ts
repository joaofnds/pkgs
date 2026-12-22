import { BrokerFactory } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";

interface Settled {
	readonly id: string;
	redeliver(): Promise<unknown>;
}

/** Delivers again the first event acknowledged through a subscription it watches, as a server that forgot the settlement does. */
export class SettledRepeat {
	private first?: Settled;

	constructor(private readonly server: FakeServer) {}

	get id(): string {
		return this.settled().id;
	}

	watching(factory: BrokerFactory, subscription: string): BrokerFactory {
		return (instance) =>
			tappedBroker(factory(instance), {
				delivered: (sub, message) =>
					overridingSettlements(message, {
						ack: async () => {
							await message.ack();
							if (sub.name !== subscription) return;

							const { id, body, deliveryCount } = message;
							this.first ??= {
								id,
								redeliver: () =>
									this.server
										.broker(instance.id)
										.redeliver(sub, { id, body, count: deliveryCount + 1 }),
							};
						},
					}),
			});
	}

	async repeat(): Promise<void> {
		await this.settled().redeliver();
	}

	private settled(): Settled {
		if (this.first === undefined)
			throw new Error("no event was acknowledged to deliver again");

		return this.first;
	}
}
