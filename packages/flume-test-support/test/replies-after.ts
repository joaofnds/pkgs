import { heldReads } from "./held-reads";

export function repliesAfter(...requests: Buffer[]): string {
	const filter = heldReads();

	for (const request of requests) filter.request(request);

	return filter.reply(Buffer.from("+OK\r\n")).toString();
}
