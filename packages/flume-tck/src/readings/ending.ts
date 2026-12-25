import { SubscriptionState, TopologyLostError } from "@joaofnds/flume";

export function ending(state: SubscriptionState): unknown {
	if (state.status !== "terminal") return state.status;

	if (state.reason !== "lost") return { reason: state.reason };

	return {
		reason: state.reason,
		cause:
			state.cause instanceof TopologyLostError
				? "TopologyLostError"
				: state.cause,
	};
}
