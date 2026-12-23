import { LedgerDeliveries } from "./ledger-deliveries";
import { LedgerDestination } from "./ledger-destination";
import { EmissionRecord } from "./ledger-emission";
import { LedgerEvidenceProblem } from "./ledger-evidence-error";

export interface LedgerObservation {
	readonly destination: LedgerDestination;
	readonly key: string;
	readonly kind: "effect" | "parking";
	readonly recordId: string;
}

export interface LedgerCounts {
	readonly deliveries: number;
	readonly effects: number;
	readonly parking: number;
}

export const NO_EVIDENCE: LedgerCounts = {
	deliveries: 0,
	effects: 0,
	parking: 0,
};

export class LedgerEvidence {
	readonly deliveries = new LedgerDeliveries();
	private readonly records = {
		effect: new Set<string>(),
		parking: new Set<string>(),
	};

	get counts(): LedgerCounts {
		return {
			deliveries: this.deliveries.count,
			effects: this.records.effect.size,
			parking: this.records.parking.size,
		};
	}

	get complete(): boolean {
		return this.records.effect.size > 0 || this.records.parking.size > 0;
	}

	record({
		kind,
		recordId,
	}: Pick<LedgerObservation, "kind" | "recordId">): void {
		this.records[kind].add(recordId);
	}

	problemWith(emission: EmissionRecord): LedgerEvidenceProblem | undefined {
		const { effects, parking } = this.counts;

		if (emission.failed) return "evidence-for-failed-publish";

		if (effects > 1) return "multiple-effects";

		if (this.deliveries.interrupted) return undefined;

		if (parking > 1) return "multiple-parked-records";

		if (effects > 0 && parking > 0) return "effect-and-parking";

		return undefined;
	}
}
