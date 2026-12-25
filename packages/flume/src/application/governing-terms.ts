import { RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { TopicSettings } from "../domain/topic-entry";
import { CountedSlots } from "../mechanism/counted-slots";
import { ConsumerTerms, DeliverySlots } from "../ports/consumer";
import {
	GoverningSettings,
	RecordedSettings,
	SubscriptionTerms,
} from "./recorded-settings";

export class GoverningTerms implements ConsumerTerms {
	readonly slots: DeliverySlots;
	private readonly leaseChanges = new Set<() => void>();
	private terms: SubscriptionTerms;
	private policy: RetryPolicy;
	private topic: TopicSettings;

	constructor(
		private readonly sub: Subscription,
		{ terms, topic }: GoverningSettings,
	) {
		this.slots = new CountedSlots(sub.slots);
		this.terms = terms;
		this.policy = new RetryPolicy(terms);
		this.topic = topic;
	}

	get leaseMs(): number {
		return this.terms.leaseMs;
	}

	get retry(): RetryPolicy {
		return this.policy;
	}

	get maxAgeMs(): number {
		return this.topic.maxAgeMs;
	}

	get removesAcknowledged(): boolean {
		return this.topic.strategy === "untilAcknowledged";
	}

	govern({ terms, topics }: RecordedSettings): void {
		const recordedTerms = terms.get(this.sub.key());
		const recordedTopic = topics.get(this.sub.topic.name);
		const earlierLeaseMs = this.terms.leaseMs;

		if (recordedTerms !== undefined) {
			this.terms = recordedTerms;
			this.policy = new RetryPolicy(recordedTerms);
		}

		if (recordedTopic !== undefined) this.topic = recordedTopic;

		if (this.terms.leaseMs === earlierLeaseMs) return;

		for (const changed of this.leaseChanges) changed();
	}

	onLeaseChange(changed: () => void): () => void {
		this.leaseChanges.add(changed);
		return () => this.leaseChanges.delete(changed);
	}
}
