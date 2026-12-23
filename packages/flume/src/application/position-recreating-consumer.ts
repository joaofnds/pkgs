import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { InFlightWork } from "../mechanism/in-flight-work";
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
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const { consumer } = this.options;
		if (sub.delivery !== DeliveryMode.Broadcast)
			return consumer.prepare(sub, terms, deliver, signal);

		const deliveries = new InFlightWork();
		const tracked = (msg: DeliveredMessage) => deliveries.track(deliver(msg));

		return new RecreatablePosition(
			await consumer.prepare(sub, terms, tracked, signal),
			{ ...this.options, sub, terms, deliver: tracked, deliveries },
		);
	}
}
