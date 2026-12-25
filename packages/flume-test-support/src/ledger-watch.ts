import { LedgerDestination } from "./ledger-destination";
import { EmissionRecord } from "./ledger-emission";
import { LedgerCounts, LedgerEvidence, NO_EVIDENCE } from "./ledger-evidence";
import { LedgerEvidenceError } from "./ledger-evidence-error";
import { LedgerFault } from "./ledger-fault";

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
		const evidence = this.evidence.get(key);
		if (evidence === undefined) return NO_EVIDENCE;

		return evidence.counts;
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
		const evidence = this.evidenceOf(key);
		const settled =
			holdsSettled?.(this.destination, key) ?? evidence.deliveries.settled;
		if (!settled) evidence.deliveries.interrupt();
	}

	missing(emissions: readonly EmissionRecord[]): string[] {
		return emissions
			.filter((emission) => this.owed(emission) && this.misses(emission))
			.map(({ key }) => key);
	}

	private misses(emission: EmissionRecord): boolean {
		const evidence = this.evidence.get(emission.key);
		if (evidence === undefined) {
			return emission.outcome === "pending" || emission.stored;
		}

		const problem = evidence.problemWith(emission);
		if (problem !== "none") {
			throw new LedgerEvidenceError({
				destination: this.destination,
				key: emission.key,
				problem,
			});
		}

		return (
			emission.outcome === "pending" || (emission.stored && !evidence.complete)
		);
	}
}
