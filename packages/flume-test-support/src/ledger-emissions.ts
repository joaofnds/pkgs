import { Random } from "@joaofnds/flume";
import { EmissionRecord, emissionId, LedgerEmission } from "./ledger-emission";
import { ReusedKeyError } from "./reused-key-error";
import { StoredEvent } from "./stored-events";

export class LedgerEmissions {
	private readonly records = new Map<string, EmissionRecord>();

	constructor(private readonly random: Random) {}

	get all(): readonly EmissionRecord[] {
		return Array.from(this.records.values());
	}

	get size(): number {
		return this.records.size;
	}

	record({ topic, key }: LedgerEmission): EmissionRecord {
		const id = emissionId({ topic, key });
		if (this.records.has(id)) throw new ReusedKeyError({ topic, key });

		const emission = new EmissionRecord({
			topic,
			key,
			eventId: this.random.id(),
			order: this.records.size,
		});

		this.records.set(id, emission);

		return emission;
	}

	maybeEmission(emission: LedgerEmission): EmissionRecord | undefined {
		return this.records.get(emissionId(emission));
	}

	confirmed(
		emissions: readonly LedgerEmission[],
	): ReadonlyMap<string, StoredEvent> {
		const confirmed = emissions
			.map((emission) => this.maybeEmission(emission))
			.filter((recorded) => recorded !== undefined)
			.filter(({ outcome }) => outcome === "confirmed");

		return new Map(
			confirmed.map(({ key, topic, eventId }) => [key, { topic, eventId }]),
		);
	}

	hasPendingOutcomeOn(topic: string): boolean {
		return this.all.some(
			(emission) => emission.topic === topic && emission.unresolved,
		);
	}

	exposeToLoss(): void {
		for (const emission of this.records.values()) emission.exposeToLoss();
	}
}
