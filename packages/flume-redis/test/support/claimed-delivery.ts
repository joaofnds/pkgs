import { FaultProxy } from "@joaofnds/flume-test-support";
import { DeliveredMessage } from "@joaofnds/flume/adapter";

import { abandonDelivery } from "./abandon-delivery";
import { ConsumerGroup } from "./consumer-group";
import { InspectedServer } from "./inspected-server";
import { OpenedBrokers } from "./opened-brokers";
import { RecordingDeliveries } from "./recording-deliveries";

export class ClaimedDelivery {
	private constructor(
		readonly id: string,
		readonly group: ConsumerGroup,
		private readonly deliveries: RecordingDeliveries,
	) {}

	static async start(
		{
			server,
			brokers,
		}: { readonly server: InspectedServer; readonly brokers: OpenedBrokers },
		through?: FaultProxy,
	): Promise<ClaimedDelivery> {
		const { topic, broker, sub } = await brokers.declare({ url: through?.url });
		const group = ConsumerGroup.onTopic(server.client, sub);
		const id = await abandonDelivery(broker, topic, group);
		const deliveries = new RecordingDeliveries();

		await brokers.consume(broker, sub, deliveries.deliver);

		return new ClaimedDelivery(id, group, deliveries);
	}

	get deliveryCounts(): number[] {
		return this.deliveries.messages.map(({ deliveryCount }) => deliveryCount);
	}

	async first(): Promise<DeliveredMessage> {
		await this.deliveries.untilCount(1);
		return this.deliveries.messages[0];
	}

	async untilDelivered(times: number): Promise<void> {
		await this.deliveries.untilCount(times);
	}
}
