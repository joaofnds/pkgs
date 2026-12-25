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
	private retention: TopicSettings;

	constructor(
		private readonly sub: Subscription,
		{ terms, retention }: GoverningSettings,
	) {
		this.slots = new CountedSlots(sub.slots);
		this.terms = terms;
		this.policy = new RetryPolicy(terms);
		this.retention = retention;
	}

	get leaseMs(): number {
		return this.terms.leaseMs;
	}

	get retry(): RetryPolicy {
		return this.policy;
	}

	get maxAgeMs(): number {
		return this.retention.maxAgeMs;
	}

	get removesAcknowledged(): boolean {
		return this.retention.strategy === "untilAcknowledged";
	}

	govern({ terms, retentions }: RecordedSettings): void {
		const recordedTerms = terms.get(this.sub.key());
		const recordedRetention = retentions.get(this.sub.topic.name);
		const earlierLeaseMs = this.terms.leaseMs;

		if (recordedTerms !== undefined) {
			this.terms = recordedTerms;
			this.policy = new RetryPolicy(recordedTerms);
		}

		if (recordedRetention !== undefined) this.retention = recordedRetention;

		if (this.terms.leaseMs === earlierLeaseMs) return;

		for (const changed of this.leaseChanges) changed();
	}

	onLeaseChange(changed: () => void): () => void {
		this.leaseChanges.add(changed);

		return () => this.leaseChanges.delete(changed);
	}
}
