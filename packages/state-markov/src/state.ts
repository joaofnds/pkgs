import { InvalidWeightError } from "./invalid-weight-error";
import { Random } from "./random";

export interface Neighbor {
	readonly state: State;
	readonly weight: number;
}

export class State {
	private neighbors: readonly Neighbor[] = [];

	constructor(
		readonly name: string,
		private readonly random: Random,
	) {}

	connect(neighbors: readonly Neighbor[]) {
		for (const { state, weight } of neighbors) {
			if (!Number.isFinite(weight) || weight < 0) {
				throw new InvalidWeightError({
					state: this.name,
					neighbor: state.name,
					weight,
				});
			}
		}

		this.neighbors = neighbors;
	}

	/** Draws the state to move to, which is this one when no neighbor has a weight. */
	next(): State {
		const total = this.neighbors.reduce((sum, { weight }) => sum + weight, 0);
		const drawn = this.random.fraction() * total;

		let reached = 0;
		for (const { state, weight } of this.neighbors) {
			reached += weight;
			if (drawn < reached) return state;
		}

		return this;
	}

	toString(): string {
		return this.name;
	}
}
