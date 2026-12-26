import { NoStatesError } from "./no-states-error";
import { Random } from "./random";
import { State } from "./state";
import { SystemRandom } from "./system-random";
import { UndefinedStateError } from "./undefined-state-error";

/**
 * The weight of each state's neighbors, by name. A weight is a share of the
 * state's own total, so 1 and 3 are the same odds as 0.25 and 0.75.
 */
export type StateMarkovSpec = Readonly<
	Record<string, Readonly<Record<string, number>>>
>;

export interface StateMarkovOptions {
	/** Pass one with a seed to repeat a run. `Math.random` by default. */
	readonly random?: Random;
}

export class StateMarkov {
	readonly states: readonly State[];
	private current: State;

	constructor(spec: StateMarkovSpec, options: StateMarkovOptions = {}) {
		const random = options.random ?? new SystemRandom();
		const states = new Map(
			Object.keys(spec).map((name) => [name, new State(name, random)]),
		);

		for (const [name, state] of states) {
			state.connect(neighborsOf(spec[name], states));
		}

		this.states = Array.from(states.values());

		const first = this.states.at(0);
		if (first === undefined) throw new NoStatesError();

		this.current = first;
	}

	get currentState(): State {
		return this.current;
	}

	transition() {
		this.current = this.current.next();
	}
}

function neighborsOf(
	weights: Readonly<Record<string, number>>,
	states: ReadonlyMap<string, State>,
) {
	return Object.entries(weights).map(([neighbor, weight]) => {
		const state = states.get(neighbor);
		if (state === undefined) throw new UndefinedStateError(neighbor);

		return { state, weight };
	});
}
