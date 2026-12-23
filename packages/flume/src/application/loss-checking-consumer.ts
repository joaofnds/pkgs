import { Subscription } from "../domain/subscription";
import { Clock } from "../ports/clock";
import {
	Consumer,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";
import { LossCheckedObservation } from "./loss-checked-observation";
import { TopologyEndReason } from "./topology-end";

export const LOSS_CHECK_DEADLINE_MS = 30_000;

const UNEXPLAINED: TopologyEndReason = "lost";

export class LossCheckingConsumer implements Consumer {
	constructor(
		private readonly consumer: Consumer,
		private readonly endingOf: (
			subscription: Subscription,
		) => Promise<TopologyEndReason>,
		private readonly clock: Clock,
	) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.consumer.prepare(sub, terms, deliver, signal);
		const lifetime = new LossCheckedObservation(prepared.lifetime, () =>
			this.boundedEndingOf(sub),
		);

		return {
			lifetime,
			activate: () => prepared.activate(),
			stop: () => prepared.stop(),
		};
	}

	private boundedEndingOf(sub: Subscription): Promise<TopologyEndReason> {
		return new Promise((resolve) => {
			const cancel = this.clock.after(LOSS_CHECK_DEADLINE_MS, () =>
				resolve(UNEXPLAINED),
			);

			this.endingOf(sub)
				.then(resolve, () => resolve(UNEXPLAINED))
				.finally(cancel);
		});
	}
}
