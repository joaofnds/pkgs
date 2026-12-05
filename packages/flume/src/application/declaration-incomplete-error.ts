import { TopologyEndReason } from "./topology-end";

export interface UndeclaredTarget {
	readonly topic: string;
	readonly subscription?: string;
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

function describe({ topic, subscription, reason }: UndeclaredTarget): string {
	const target =
		subscription === undefined
			? `topic ${topic}`
			: `subscription ${subscription} on ${topic}`;
	return `${target} (${reason})`;
}
