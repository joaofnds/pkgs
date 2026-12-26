import {
	ConsumerOutcome,
	ConsumerState,
	ParkingLostError,
	TopologyLostError,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";
import {
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";

import { withEndingsRelabelled } from "./with-endings-relabelled";

function relabel<T extends ConsumerState | ConsumerOutcome>(state: T): T {
	if (
		state.status !== "terminal" ||
		state.reason !== "lost" ||
		!(state.cause instanceof ParkingLostError)
	) {
		return state;
	}

	return {
		...state,
		cause: new TopologyLostError({
			lost: ["messages"],
			cause: state.cause.cause,
		}),
	};
}

export class ReportsParkingLossAsTopologyLoss extends BrokerDecorator {
	override async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		return withEndingsRelabelled(
			await this.inner.prepare(sub, terms, deliver, signal),
			relabel,
		);
	}
}
