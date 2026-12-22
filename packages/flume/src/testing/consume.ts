import { Subscription } from "../domain/subscription";
import { activateConsumer } from "../mechanism/activate-consumer";
import { Consumer, DeliveredMessage, RunningConsumer } from "../ports/consumer";

/** Reads a subscription straight from a broker, under the lease the subscription declares. */
export async function consume(
	consumer: Consumer,
	sub: Subscription,
	deliver: (msg: DeliveredMessage) => Promise<void>,
): Promise<RunningConsumer> {
	return activateConsumer(
		await consumer.prepare(
			sub,
			{ leaseMs: sub.leaseMs, removesAcknowledged: false },
			deliver,
		),
	);
}
