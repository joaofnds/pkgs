import { StoredEvents } from "./stored-events";

export type LedgerPublishOutcome =
	"pending" | "confirmed" | "found" | "refused" | "rejected" | "unknown";

export interface LedgerEmission {
	readonly topic: string;
	readonly key: string;
}

export function emissionId({ topic, key }: LedgerEmission): string {
	return JSON.stringify([topic, key]);
}

export class EmissionRecord implements LedgerEmission {
	readonly topic: string;
	readonly key: string;
	readonly eventId: string;
	readonly order: number;
	private current: LedgerPublishOutcome = "pending";
	private delivered = 0;
	private mayBeLost: boolean;

	constructor(props: {
		readonly topic: string;
		readonly key: string;
		readonly eventId: string;
		readonly order: number;
		readonly mayBeLost: boolean;
	}) {
		this.topic = props.topic;
		this.key = props.key;
		this.eventId = props.eventId;
		this.order = props.order;
		this.mayBeLost = props.mayBeLost;
	}

	get outcome(): LedgerPublishOutcome {
		return this.current;
	}

	get unresolved(): boolean {
		return this.current === "pending" || this.current === "unknown";
	}

	get stored(): boolean {
		return this.current === "confirmed" || this.current === "found";
	}

	get failed(): boolean {
		return this.current === "refused" || this.current === "rejected";
	}

	settleAs(outcome: LedgerPublishOutcome): void {
		this.current = outcome;
	}

	deliver(): void {
		this.delivered += 1;
	}

	exposeToLoss(): void {
		this.mayBeLost = true;
	}

	/** Settles an emit whose publish came back unknown by whether the broker stored its event. A delivery shows that it did, and settles the emit unless the broker may have lost the event since. The write may still land after a read that finds nothing, so such a read stands only when no delivery came while it ran. */
	async settleBy(stored: StoredEvents): Promise<void> {
		let deliveredBefore: number;
		do {
			deliveredBefore = this.delivered;
			if (
				(deliveredBefore > 0 && !this.mayBeLost) ||
				(await stored.has({ topic: this.topic, eventId: this.eventId }))
			) {
				this.current = "found";
				return;
			}
		} while (this.delivered > deliveredBefore);

		this.current = "unknown";
	}
}
