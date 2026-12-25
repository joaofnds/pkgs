import { describeTarget, TopologyTarget } from "../domain/topology-target";
import { END_MEANING, TopologyEndReason } from "./topology-end";

const RECREATABLE: readonly TopologyEndReason[] = ["lost", "retired"];

const RECREATE_HINT =
	" To create one that was retired or is gone again, empty, name it in the recreate option.";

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

function describe(target: UndeclaredTarget): string {
	return `${describeTarget(target)} ${END_MEANING[target.reason]}`;
}

function hintFor(targets: readonly UndeclaredTarget[]): string {
	return targets.some(({ reason }) => RECREATABLE.includes(reason))
		? RECREATE_HINT
		: "";
}
