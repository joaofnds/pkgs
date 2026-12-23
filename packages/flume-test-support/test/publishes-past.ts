import { dropNatsPublishes } from "../src/nats-publish-filter";

export function publishesPast(subject: string, ...chunks: string[]): string {
	const filter = dropNatsPublishes(subject);

	return chunks
		.map((chunk) => filter.request(Buffer.from(chunk)).toString())
		.join("");
}
