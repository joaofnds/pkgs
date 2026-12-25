import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopologyEntry } from "../domain/topology-entry";
import { TopologyTarget } from "../domain/topology-target";
import { TopologyStore } from "../ports/topology-store";
import { EntryRef, subscriptionEntry, topicEntry } from "./entry-ref";
import { SubscriptionSource, subscriptionSource } from "./entry-source";
import { RetireRejectedError } from "./retire-rejected-error";
import { RecordedEntry, TopologyRecord } from "./topology-record";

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
		const declared = await this.declaredEntry(topicEntry(topic), target);
		const owner = declared.entry.owner;
		if (owner !== namespace) {
			throw new RetireRejectedError(target, {
				reason: "not-owner",
				owner,
			});
		}

		const activeSubscriptions = await this.activeSubscriptions(topic);
		if (activeSubscriptions.length > 0) {
			throw new RetireRejectedError(target, {
				reason: "active-subscriptions",
				activeSubscriptions,
			});
		}

		await this.retireEntry(topicEntry(topic), target);
		await this.store.deleteTopic(topic);
	}

	private async activeSubscriptions(
		topic: Topic,
	): Promise<readonly SubscriptionSource[]> {
		const active: SubscriptionSource[] = [];
		for (const address of await this.store.listSubscriptions(topic)) {
			const entry = await this.record.maybeEntry(subscriptionEntry(address));
			if (entry?.state === "active") active.push(subscriptionSource(address));
		}

		return active;
	}

	private async retireEntry(
		ref: EntryRef<TopologyEntry>,
		target: TopologyTarget,
	): Promise<void> {
		for (;;) {
			const current = await this.declaredEntry(ref, target);
			const next = current.entry.retire();
			const replaced = await this.record.replace(ref, { current, next });
			if (replaced) return;
		}
	}

	private async declaredEntry<E extends TopologyEntry>(
		ref: EntryRef<E>,
		target: TopologyTarget,
	): Promise<RecordedEntry<E>> {
		const recorded = await this.record.maybeRecordedEntry(ref);
		if (recorded === undefined) {
			throw new RetireRejectedError(target, { reason: "not-declared" });
		}

		return recorded;
	}
}
