import { RetryPolicy } from "../domain/retry-policy";
import { ConsumerTerms } from "../ports/consumer";

/** The flume-enforced settings of a subscription, as its record entry holds them. */
export interface SubscriptionTerms {
	readonly leaseMs: number;
	readonly maxAttempts: number;
}

export class GoverningTerms implements ConsumerTerms {
	private readonly leaseChanges = new Set<() => void>();
	private lease: number;
	private policy: RetryPolicy;

	constructor(
		{ leaseMs, maxAttempts }: SubscriptionTerms,
		readonly removesAcknowledged: boolean,
	) {
		this.lease = leaseMs;
		this.policy = new RetryPolicy({ maxAttempts });
	}

	get leaseMs(): number {
		return this.lease;
	}

	get retry(): RetryPolicy {
		return this.policy;
	}

	govern({ leaseMs, maxAttempts }: SubscriptionTerms): void {
		if (maxAttempts !== this.policy.maxAttempts)
			this.policy = new RetryPolicy({ maxAttempts });
		if (leaseMs === this.lease) return;

		this.lease = leaseMs;
		for (const changed of this.leaseChanges) changed();
	}

	onLeaseChange(changed: () => void): () => void {
		this.leaseChanges.add(changed);
		return () => this.leaseChanges.delete(changed);
	}
}
