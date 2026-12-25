import { ParkingStore } from "@joaofnds/flume/adapter";
import { BrokerDecorator } from "@joaofnds/flume-test-support";

export class RedrivesUnreadableEntries extends BrokerDecorator {
	override get parking(): ParkingStore {
		const inner = this.inner.parking;
		return {
			list: (subscription, page, signal) =>
				inner.list(subscription, page, signal),
			redrive: (subscription, page, rules, signal) =>
				inner.redrive(
					subscription,
					page,
					{
						admit: (entries) => rules.admit(entries),
						choose: (entry) => {
							const choice = rules.choose(entry);
							if (choice.kind === "move" || entry.kind === "unreadable") {
								return choice;
							}

							return { kind: "move", envelope: entry.frame };
						},
					},
					signal,
				),
		};
	}
}
