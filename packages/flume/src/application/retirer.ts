import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopologyEntry, TopologyEntryState } from "../domain/topology-entry";
import { TopologyTarget } from "../domain/topology-target";
import { TopologyStore } from "../ports/topology-store";
import { EntryRef, subscriptionEntry, topicEntry } from "./entry-ref";
import { subscriptionSource } from "./entry-source";
import { RetireRejectedError } from "./retire-rejected-error";
import { TopologyRecord } from "./topology-record";

interface RecordedSubscription {
	readonly address: SubscriptionAddress;
	readonly state: TopologyEntryState;
}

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
		const recorded = await this.record.maybeEntry(topicEntry(topic));
		if (recorded !== undefined && recorded.owner !== namespace) {
			throw new RetireRejectedError(target, {
				reason: "not-owner",
				owner: recorded.owner,
			});
		}

		const subscriptions = await this.recordedSubscriptions(topic);
		const activeSubscriptions = subscriptions
			.filter(({ state }) => state === "active")
			.map(({ address }) => subscriptionSource(address));
		if (activeSubscriptions.length > 0) {
			throw new RetireRejectedError(target, {
				reason: "active-subscriptions",
				activeSubscriptions,
			});
		}

		const createdAhead = recorded === undefined && subscriptions.length > 0;
		if (!createdAhead) await this.retireEntry(topicEntry(topic), target);

		await this.store.deleteTopic(topic);
	}

	private async recordedSubscriptions(
		topic: Topic,
	): Promise<readonly RecordedSubscription[]> {
		const recorded: RecordedSubscription[] = [];
		for (const address of await this.store.listSubscriptions(topic)) {
			const entry = await this.record.maybeEntry(subscriptionEntry(address));
			if (entry !== undefined) recorded.push({ address, state: entry.state });
		}

		return recorded;
	}

	private async retireEntry(
		ref: EntryRef<TopologyEntry>,
		target: TopologyTarget,
	): Promise<void> {
		for (;;) {
			const current = await this.record.maybeRecordedEntry(ref);
			if (current === undefined) {
				throw new RetireRejectedError(target, { reason: "not-declared" });
			}

			const next = current.entry.retire();
			if (await this.record.replace(ref, { current, next })) return;
		}
	}
}
