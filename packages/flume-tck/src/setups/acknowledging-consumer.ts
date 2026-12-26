import { DeliveredMessage, RunningConsumer } from "@joaofnds/flume/adapter";

import { Collector } from "../collector";
import { ContractFixture } from "../contract-fixture";
import { SubscriptionOptions } from "../drivers/case-names";

export interface AcknowledgingConsumer {
	readonly received: Collector<DeliveredMessage>;
	readonly consumer: RunningConsumer;
}

export async function acknowledgingConsumer(
	fixture: ContractFixture,
	options?: SubscriptionOptions,
): Promise<AcknowledgingConsumer> {
	const received = fixture.collector<DeliveredMessage>();
	const consumer = await fixture.consume(
		"charge",
		async (msg) => {
			received.add(msg);
			await msg.ack();
		},
		options,
	);

	return { received, consumer };
}
