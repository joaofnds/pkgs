import { ConsumerOutcome, ConsumerState } from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";
import {
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";

import { withEndingsRelabelled } from "./with-endings-relabelled";

function relabel<T extends ConsumerState | ConsumerOutcome>(state: T): T {
	if (state.status !== "terminal" || state.reason !== "lost") return state;

	return { ...state, reason: "failed" };
}

export class ReportsLossAsFailure extends BrokerDecorator {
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
