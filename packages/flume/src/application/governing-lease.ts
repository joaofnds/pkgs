import { SubscriptionLease } from "../ports/consumer";

export class GoverningLease implements SubscriptionLease {
	private readonly changes = new Set<() => void>();

	constructor(private current: number) {}

	get leaseMs(): number {
		return this.current;
	}

	govern(leaseMs: number): void {
		if (leaseMs === this.current) return;

		this.current = leaseMs;
		for (const changed of this.changes) changed();
	}

	onChange(changed: () => void): () => void {
		this.changes.add(changed);
		return () => this.changes.delete(changed);
	}
}
