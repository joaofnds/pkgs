import { EventId } from "@joaofnds/flume";
import { ParkingStore } from "@joaofnds/flume/adapter";
import { BrokerDecorator } from "@joaofnds/flume-test-support";

export class RedrivesToTheTopic extends BrokerDecorator {
	override get parking(): ParkingStore {
		const inner = this.inner.parking;
		return {
			list: (subscription, page, signal) =>
				inner.list(subscription, page, signal),
			redrive: async (subscription, page, rules, signal) => {
				let moved = 0;

				for (const entry of await inner.list(subscription, page, signal)) {
					const choice = rules.choose(entry);
					if (choice.kind === "skip") continue;

					await this.inner.publish(
						subscription.topic,
						choice.envelope,
						new EventId({ producer: "mutant", value: entry.position }),
					);
					moved++;
				}

				return { moved, skipped: [] };
			},
		};
	}
}
