import { Subscription } from "../domain/subscription";
import { activateConsumer } from "../mechanism/activate-consumer";
import {
	Consumer,
	ConsumerTerms,
	DeliveredMessage,
	RunningConsumer,
} from "../ports/consumer";
import { consumerTerms } from "./consumer-terms";

export async function consume(
	consumer: Consumer,
	sub: Subscription,
	deliver: (msg: DeliveredMessage) => Promise<void>,
	terms: ConsumerTerms = consumerTerms(sub),
): Promise<RunningConsumer> {
	return activateConsumer(
		await consumer.prepare(sub, terms, deliver, new AbortController().signal),
	);
}
