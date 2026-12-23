import {
	SubscriptionAddress,
	subscriptionKey,
} from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { LostResource, SubscriptionGaps } from "../ports/retention-sweep";
import { RemovedCount } from "./fake-group";

/** The gap and expired parked totals a fake server keeps for each subscription that lost something. */
export class FakeGapTotals {
	private readonly totals = new Map<string, SubscriptionGaps>();

	of(topic: Topic): readonly SubscriptionGaps[] {
		return [...this.totals.values()].filter(({ subscription }) =>
			subscription.topic.equals(topic),
		);
	}

	removed(subscription: SubscriptionAddress, count: RemovedCount): void {
		const { totals, parked } = this.current(subscription);

		this.totals.set(subscriptionKey(subscription), {
			subscription: new SubscriptionAddress(subscription),
			parked,
			totals: {
				neverDelivered: {
					count: totals.neverDelivered.count + count.neverDelivered,
					bound: "exact",
				},
				removedWhilePending: {
					count: totals.removedWhilePending.count + count.removedWhilePending,
					bound: "exact",
				},
				unknown: totals.unknown,
			},
		});
	}

	expired(subscription: SubscriptionAddress, count: number): void {
		const current = this.current(subscription);
		const { parked } = current;

		this.totals.set(subscriptionKey(subscription), {
			...current,
			parked: { ...parked, expired: parked.expired + count },
		});
	}

	/** Adds one count of unknown size to the subscription's gap totals, or, for its parking, to its expired parked totals. */
	lost(subscription: SubscriptionAddress, resource: LostResource): void {
		const current = this.current(subscription);
		const { totals, parked } = current;

		this.totals.set(
			subscriptionKey(subscription),
			resource === "parking"
				? { ...current, parked: { ...parked, unknown: parked.unknown + 1 } }
				: { ...current, totals: { ...totals, unknown: totals.unknown + 1 } },
		);
	}

	forget(topic: Topic): void {
		for (const [key, { subscription }] of this.totals)
			if (subscription.topic.equals(topic)) this.totals.delete(key);
	}

	private current(subscription: SubscriptionAddress): SubscriptionGaps {
		return (
			this.totals.get(subscriptionKey(subscription)) ?? {
				subscription: new SubscriptionAddress(subscription),
				totals: {
					neverDelivered: { count: 0, bound: "exact" },
					removedWhilePending: { count: 0, bound: "exact" },
					unknown: 0,
				},
				parked: { expired: 0, unknown: 0 },
			}
		);
	}
}
