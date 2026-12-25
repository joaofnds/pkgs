import { Subscription } from "../domain/subscription";
import { Clock } from "../ports/clock";
import {
	Consumer,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";
import { Random } from "../ports/random";
import { LossCheckedReader } from "./loss-checked-reader";
import { TopologyEndReason } from "./topology-end";

export class LossCheckingConsumer implements Consumer {
	constructor(
		private readonly options: {
			readonly consumer: Consumer;
			readonly endingOf: (sub: Subscription) => Promise<TopologyEndReason>;
			readonly clock: Clock;
			readonly random: Random;
		},
	) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.options.consumer.prepare(
			sub,
			terms,
			deliver,
			signal,
		);

		return new LossCheckedReader(prepared, { ...this.options, sub });
	}
}
