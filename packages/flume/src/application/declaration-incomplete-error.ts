import { describeTarget, TopologyTarget } from "../domain/topology-target";
import { TopologyEndReason } from "./topology-end";

export interface UndeclaredTarget extends TopologyTarget {
	readonly reason: TopologyEndReason;
}

export class DeclarationIncompleteError extends Error {
	constructor(readonly targets: readonly UndeclaredTarget[]) {
		super(
			`declare() declared every target it could, and left these undeclared: ${targets.map(describe).join(", ")}`,
		);
		this.name = "DeclarationIncompleteError";
	}
}

function describe(target: UndeclaredTarget): string {
	return `${describeTarget(target)} (${target.reason})`;
}
