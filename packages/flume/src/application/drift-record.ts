import { TopologyDriftObservation } from "../ports/probe";
import { EntrySource } from "./entry-source";

export class DriftRecord {
	private observed: readonly TopologyDriftObservation[] = [];

	constructor(
		private readonly report: (observation: TopologyDriftObservation) => void,
	) {}

	current(): readonly TopologyDriftObservation[] {
		return this.observed;
	}

	add(drift: readonly TopologyDriftObservation[]): void {
		const unseen = this.unseen(drift);

		this.observed = [...this.observed, ...unseen];

		for (const observation of unseen) this.report(observation);
	}

	replace(
		drift: readonly TopologyDriftObservation[],
		unread: readonly EntrySource[],
	): void {
		const kept = this.observed.filter((seen) =>
			unread.some((source) => sameSource(seen, source)),
		);
		const next = [...drift, ...kept];
		const unseen = this.unseen(next);

		this.observed = next;

		for (const observation of unseen) this.report(observation);
	}

	private unseen(
		drift: readonly TopologyDriftObservation[],
	): readonly TopologyDriftObservation[] {
		return drift.filter((observation) => !this.has(observation));
	}

	private has(observation: TopologyDriftObservation): boolean {
		return this.observed.some((seen) => sameDrift(seen, observation));
	}
}

function sameSource(
	drift: TopologyDriftObservation,
	source: EntrySource,
): boolean {
	return (
		drift.topic === source.topic &&
		drift.namespace === source.namespace &&
		drift.subscription === source.subscription
	);
}

function sameDrift(
	a: TopologyDriftObservation,
	b: TopologyDriftObservation,
): boolean {
	return (
		sameSource(a, b) &&
		a.field === b.field &&
		a.declared === b.declared &&
		a.actual === b.actual
	);
}
