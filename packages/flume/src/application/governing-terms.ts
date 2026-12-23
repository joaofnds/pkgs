import { RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { TopicSettings } from "../domain/topology-entry";
import { ConsumerTerms } from "../ports/consumer";
import { RecordedSettings, SubscriptionTerms } from "./recorded-settings";

/** The recorded settings a subscription's deliveries run under, as the last read of the record found them. */
export class GoverningTerms implements ConsumerTerms {
	private readonly leaseChanges = new Set<() => void>();
	private terms: SubscriptionTerms;
	private policy: RetryPolicy;
	private retention: TopicSettings;

	constructor(
		private readonly sub: Subscription,
		{ terms, retentions }: RecordedSettings,
	) {
		const recorded = terms.get(sub.key());
		if (recorded === undefined)
			throw new Error(`the record read holds no terms for ${sub.key()}`);

		const retention = retentions.get(sub.topic.key());
		if (retention === undefined)
			throw new Error(
				`the record read holds no retention for ${sub.topic.key()}`,
			);

		this.terms = recorded;
		this.policy = new RetryPolicy(recorded);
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

	/** Takes what a later read of the record found, which holds nothing for an entry it could not read. */
	govern({ terms, retentions }: RecordedSettings): void {
		const { leaseMs } = this.terms;

		this.terms = terms.get(this.sub.key()) ?? this.terms;
		this.policy = new RetryPolicy(this.terms);
		this.retention = retentions.get(this.sub.topic.key()) ?? this.retention;

		if (this.terms.leaseMs === leaseMs) return;

		for (const changed of this.leaseChanges) changed();
	}

	onLeaseChange(changed: () => void): () => void {
		this.leaseChanges.add(changed);

		return () => this.leaseChanges.delete(changed);
	}
}
