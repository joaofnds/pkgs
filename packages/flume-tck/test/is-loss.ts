import { ConsumerState } from "@joaofnds/flume";

export function isLoss(state: ConsumerState): boolean {
	return state.status === "terminal" && state.reason === "lost";
}
