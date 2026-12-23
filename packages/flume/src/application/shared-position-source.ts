import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { TopologyStore } from "../ports/topology-store";
import { endedWithout } from "./declaration-settlement";
import { foundOrCreated } from "./found-or-created";
import { PositionReading, PositionSource } from "./position-source";

export class SharedPositionSource implements PositionSource {
	constructor(private readonly store: TopologyStore) {}

	async recorded(subscription: Subscription): Promise<PositionReading> {
		const position = await this.store.inspectPosition(subscription);
		if (position.kind === "absent") return endedWithout(position.lost);

		return position;
	}

	unrecorded(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PositionReading> {
		return foundOrCreated(this.store, subscription, start);
	}
}
