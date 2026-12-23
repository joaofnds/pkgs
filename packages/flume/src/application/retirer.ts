import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopologyEntryAddress, TopologyStore } from "../ports/topology-store";
import { RetiredName, RetireRejectedError } from "./retire-rejected-error";
import { TopologyRecord } from "./topology-record";

/** Retires a topic or a subscription: its record entry first, so no instance declares it again, and then what the broker holds for it. */
export class Retirer {
	private readonly record: TopologyRecord;

	constructor(private readonly store: TopologyStore) {
		this.record = new TopologyRecord(store);
	}

	async retire(subscription: SubscriptionAddress): Promise<void> {
		await this.retireEntry(
			{ kind: "subscription", subscription },
			{ topic: subscription.topic.name, subscription: subscription.name },
		);

		await this.store.deletePosition(subscription);
	}

	async retireTopic(topic: Topic, namespace: string): Promise<void> {
		const target = { topic: topic.name };
		const recorded = await this.record.topic(topic);
		if (recorded !== undefined && recorded.owner !== namespace)
			throw new RetireRejectedError("not-owner", target);

		if (await this.anySubscriptionActive(topic))
			throw new RetireRejectedError("active-subscriptions", target);

		await this.retireEntry({ kind: "topic", topic }, target);

		await this.store.deleteTopic(topic);
	}

	private async anySubscriptionActive(topic: Topic): Promise<boolean> {
		for (const subscription of await this.store.listSubscriptions(topic)) {
			const recorded = await this.record.read({
				kind: "subscription",
				subscription,
			});
			if (recorded?.entry.state === "active") return true;
		}

		return false;
	}

	private async retireEntry(
		address: TopologyEntryAddress,
		target: RetiredName,
	): Promise<void> {
		for (;;) {
			const recorded = await this.record.read(address);
			if (recorded === undefined)
				throw new RetireRejectedError("not-declared", target);

			if (recorded.entry.state === "retired") return;

			if (await this.record.replace(address, recorded, recorded.entry.retire()))
				return;
		}
	}
}
