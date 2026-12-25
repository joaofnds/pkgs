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
	private mayBeLost = false;

	constructor(props: {
		readonly topic: string;
		readonly key: string;
		readonly eventId: string;
		readonly order: number;
	}) {
		this.topic = props.topic;
		this.key = props.key;
		this.eventId = props.eventId;
		this.order = props.order;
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

	async settleBy(stored: StoredEvents): Promise<void> {
		let deliveredBefore: number;
		do {
			deliveredBefore = this.delivered;
			if (await this.foundIn(stored)) {
				this.current = "found";
				return;
			}
		} while (this.delivered > deliveredBefore);

		this.current = "unknown";
	}

	private async foundIn(stored: StoredEvents): Promise<boolean> {
		if (this.delivered > 0 && !this.mayBeLost) return true;

		return stored.has({ topic: this.topic, eventId: this.eventId });
	}
}
