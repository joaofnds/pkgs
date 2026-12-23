import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { Clock } from "../ports/clock";
import {
	Consumer,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";
import { Random } from "../ports/random";
import { RecreatablePosition } from "./recreatable-position";
import { TopologyEndReason } from "./topology-end";

/** Recreates a broadcast position the broker deleted while its instance read it, since a position is the instance's own and a new one at new messages loses only what was published meanwhile. */
export class PositionRecreatingConsumer implements Consumer {
	constructor(
		private readonly options: {
			readonly consumer: Consumer;
			readonly endingOf: (sub: Subscription) => Promise<TopologyEndReason>;
			readonly recreate: (sub: Subscription) => Promise<void>;
			readonly lost: (sub: Subscription) => void;
			readonly clock: Clock;
			readonly random: Random;
		},
	) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const { consumer } = this.options;
		const prepared = await consumer.prepare(sub, terms, deliver, signal);

		if (sub.delivery !== DeliveryMode.Broadcast) return prepared;

		return new RecreatablePosition(prepared, {
			...this.options,
			sub,
			terms,
			deliver,
		});
	}
}
