import { dropNatsDeliveries } from "../src/nats-delivery-filter";

export function deliveriesPast(ackPrefix: string, ...chunks: string[]): string {
	const filter = dropNatsDeliveries(ackPrefix);

	return chunks
		.map((chunk) => filter.reply(Buffer.from(chunk)).toString())
		.join("");
}
