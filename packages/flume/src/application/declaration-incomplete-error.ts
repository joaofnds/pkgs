import { describeTarget, TopologyTarget } from "../domain/topology-target";
import { END_MEANING, TopologyEndReason } from "./topology-end";

const RECREATABLE: readonly TopologyEndReason[] = ["lost", "retired"];

const RECREATE_HINT =
	" To create one that was retired or is gone again, empty, name it in the recreate option. The service that owns a topic recreates it first, then its subscriptions can come back.";

export interface UndeclaredTarget extends TopologyTarget {
	readonly reason: TopologyEndReason;
}

export class DeclarationIncompleteError extends Error {
	constructor(readonly targets: readonly UndeclaredTarget[]) {
		super(
			`declare() declared every target it could, and left these undeclared: ${targets.map(describe).join(", ")}.${hintFor(targets)}`,
		);
		this.name = "DeclarationIncompleteError";
	}
}

function describe({ topic, subscription, reason }: UndeclaredTarget): string {
	const ended =
		subscription === undefined
			? describeTarget({ topic })
			: `subscription "${subscription}" or its topic "${topic}"`;

	return `${ended} ${END_MEANING[reason]}`;
}

function hintFor(targets: readonly UndeclaredTarget[]): string {
	return targets.some(({ reason }) => RECREATABLE.includes(reason))
		? RECREATE_HINT
		: "";
}
