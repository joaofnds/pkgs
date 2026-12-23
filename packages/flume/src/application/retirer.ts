import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopologyEntry } from "../domain/topology-entry";
import { TopologyStore } from "../ports/topology-store";
import { EntryRef, subscriptionEntry, topicEntry } from "./entry-ref";
import { RetireRejectedError } from "./retire-rejected-error";
import { TopologyRecord } from "./topology-record";
import { TopologyTarget } from "./topology-target";

/** The record entry goes first, so no instance declares again what this deletes. */
export class Retirer {
	private readonly record: TopologyRecord;

	constructor(private readonly store: TopologyStore) {
		this.record = new TopologyRecord(store);
	}

	async retire(subscription: SubscriptionAddress): Promise<void> {
		await this.retireEntry(subscriptionEntry(subscription), {
			topic: subscription.topic.name,
			subscription: subscription.name,
		});

		await this.store.deletePosition(subscription);
	}

	async retireTopic(topic: Topic, namespace: string): Promise<void> {
		const target = { topic: topic.name };
		const recorded = await this.record.entry(topicEntry(topic));
		if (recorded !== undefined && recorded.owner !== namespace)
			throw new RetireRejectedError("not-owner", target);

		if (await this.anySubscriptionActive(topic))
			throw new RetireRejectedError("active-subscriptions", target);

		await this.retireEntry(topicEntry(topic), target);

		await this.store.deleteTopic(topic);
	}

	private async anySubscriptionActive(topic: Topic): Promise<boolean> {
		for (const subscription of await this.store.listSubscriptions(topic)) {
			const recorded = await this.record.entry(subscriptionEntry(subscription));
			if (recorded?.state === "active") return true;
		}

		return false;
	}

	private async retireEntry(
		ref: EntryRef<TopologyEntry>,
		target: TopologyTarget,
	): Promise<void> {
		for (;;) {
			const current = await this.record.read(ref);
			if (current === undefined)
				throw new RetireRejectedError("not-declared", target);

			if (current.entry.state === "retired") return;

			const next = current.entry.retire();
			if (await this.record.replace(ref, { current, next })) return;
		}
	}
}
