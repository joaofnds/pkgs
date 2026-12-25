import { DeliveredMessage } from "@joaofnds/flume/adapter";

export class ReceivedDelivery {
	private readonly arrival = Promise.withResolvers<DeliveredMessage>();
	readonly message = this.arrival.promise;

	readonly receive = async (msg: DeliveredMessage): Promise<void> => {
		this.arrival.resolve(msg);
	};
}
