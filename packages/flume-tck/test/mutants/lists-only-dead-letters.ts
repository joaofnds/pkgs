import { BrokerDecorator } from "@joaofnds/flume-test-support";
import { ParkedEntry, ParkingStore } from "@joaofnds/flume/adapter";
import { DeadLetter } from "@joaofnds/flume/adapter/testing";

function decodes(entry: ParkedEntry): boolean {
	if (entry.kind === "unreadable") return false;

	try {
		DeadLetter.parse(entry.frame);
		return true;
	} catch {
		return false;
	}
}

export class ListsOnlyDeadLetters extends BrokerDecorator {
	override get parking(): ParkingStore {
		const inner = this.inner.parking;
		return {
			list: async (subscription, page, signal) => {
				const listed = await inner.list(subscription, page, signal);
				return listed.filter(decodes);
			},
			redrive: (subscription, page, rules, signal) =>
				inner.redrive(subscription, page, rules, signal),
		};
	}
}
