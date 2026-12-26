import { EventId } from "@joaofnds/flume";
import { Subscription } from "@joaofnds/flume/adapter";

import { OpenedBrokers } from "./opened-brokers";

export async function deliverOnFreshInstances(
	brokers: OpenedBrokers,
	sub: Subscription,
	restarts: number,
): Promise<void> {
	for (let restart = 0; restart < restarts; restart++) {
		const broker = await brokers.connect();
		const delivered = Promise.withResolvers<void>();
		const consumer = await brokers.consume(broker, sub, async (msg) => {
			await msg.ack();
			delivered.resolve();
		});

		await broker.publish(
			sub.topic,
			new Uint8Array([restart]),
			new EventId({ producer: "billing", value: `e-${restart}` }),
		);
		await delivered.promise;
		await consumer.stop();
		await broker.close(new AbortController().signal);
	}
}
