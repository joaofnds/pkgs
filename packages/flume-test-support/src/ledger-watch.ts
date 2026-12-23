import { LedgerDestination } from "./ledger-destination";
import { EmissionRecord } from "./ledger-emission";
import { LedgerCounts, LedgerEvidence, NO_EVIDENCE } from "./ledger-evidence";
import { LedgerEvidenceError } from "./ledger-evidence-error";
import { LedgerFault } from "./ledger-fault";

/** One subscribed destination, owed every emission to its topic from the moment it subscribed. */
export class LedgerWatch {
	private readonly evidence = new Map<string, LedgerEvidence>();

	constructor(
		readonly destination: LedgerDestination,
		private readonly since: number,
	) {}

	owed({ topic, order }: EmissionRecord): boolean {
		return topic === this.destination.topic && order >= this.since;
	}

	counts(key: string): LedgerCounts {
		return this.evidence.get(key)?.counts ?? NO_EVIDENCE;
	}

	evidenceOf(key: string): LedgerEvidence {
		const existing = this.evidence.get(key);
		if (existing) return existing;

		const created = new LedgerEvidence();

		this.evidence.set(key, created);

		return created;
	}

	interruptEveryUnsettled(fault: LedgerFault): void {
		for (const key of this.evidence.keys()) this.interruptUnsettled(fault, key);
	}

	interruptUnsettled({ holdsSettled }: LedgerFault, key: string): void {
		const { deliveries } = this.evidenceOf(key);
		const settled = holdsSettled?.(this.destination, key) ?? deliveries.settled;
		if (!settled) deliveries.interrupt();
	}

	/** The keys of the emissions it is owed that have yet to take effect or be parked. Throws on evidence no correct run leaves. */
	missing(emissions: readonly EmissionRecord[]): string[] {
		return emissions
			.filter((emission) => this.owed(emission) && this.misses(emission))
			.map(({ key }) => key);
	}

	private misses(emission: EmissionRecord): boolean {
		const evidence = this.evidence.get(emission.key);
		const problem = evidence?.problemWith(emission);
		if (problem)
			throw new LedgerEvidenceError({
				destination: this.destination,
				key: emission.key,
				problem,
			});

		return (
			emission.outcome === "pending" ||
			(emission.stored && !(evidence?.complete ?? false))
		);
	}
}
