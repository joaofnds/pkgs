import {
	type Consumer,
	type ConsumerTerms,
	type DeliveredMessage,
	type PreparedConsumer,
	Subscription,
} from "../adapter";
import { preparedHandle } from "./prepared-handle";

export class DeliveringOnActivation implements Consumer {
	private readonly delivery = Promise.withResolvers<void>();
	readonly delivered = this.delivery.promise;

	constructor(private readonly message: DeliveredMessage) {}

	async prepare(
		_sub: Subscription,
		_terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		const reader = preparedHandle();
		return {
			...reader,
			activate: async () => {
				await deliver(this.message);
				await reader.activate();
				this.delivery.resolve();
			},
		};
	}
}
