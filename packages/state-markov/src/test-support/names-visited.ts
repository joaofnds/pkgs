import { StateMarkov } from "../state-markov";

export function namesVisited(chain: StateMarkov, transitions: number) {
	return Array.from({ length: transitions }, () => {
		chain.transition();

		return chain.currentState.name;
	});
}
