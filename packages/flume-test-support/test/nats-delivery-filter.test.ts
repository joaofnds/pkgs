import { describe, expect, it } from "bun:test";
import { dropNatsDeliveries } from "../src/nats-delivery-filter";

const ACKS = "$JS.ACK.s.held.";

function filtered(...chunks: string[]): string {
	const filter = dropNatsDeliveries(ACKS);
	return chunks
		.map((chunk) => filter.reply(Buffer.from(chunk)).toString())
		.join("");
}

describe(dropNatsDeliveries, () => {
	it("passes frames that deliver for other consumers whole", () => {
		const frames =
			'INFO {"max_payload":1048576}\r\nMSG orders 1 $JS.ACK.s.other.1.1.1.0.0 2\r\nhi\r\nPING\r\n';

		expect(filtered(frames)).toBe(frames);
	});

	it("drops a delivery whose reply subject starts with its prefix and keeps the frames around it", () => {
		expect(
			filtered(`PING\r\nMSG orders 1 ${ACKS}1.1.1.0.0 2\r\nhi\r\nPONG\r\n`),
		).toBe("PING\r\nPONG\r\n");
	});

	it("drops a delivery with headers", () => {
		expect(
			filtered(
				`HMSG orders 1 ${ACKS}1.1.1.0.0 12 14\r\nNATS/1.0\r\n\r\nhi\r\nPING\r\n`,
			),
		).toBe("PING\r\n");
	});

	it("drops a delivery split across chunks", () => {
		expect(
			filtered(`MSG orders 1 ${ACKS}1.1`, ".1.0.0 3\r\nab", "c\r\nPING\r\n"),
		).toBe("PING\r\n");
	});

	it("passes a message with no reply subject", () => {
		const frame = `MSG ${ACKS}x 1 2\r\nhi\r\n`;

		expect(filtered(frame)).toBe(frame);
	});

	it("passes deliveries once dropping ends", () => {
		let dropping = true;
		const filter = dropNatsDeliveries(ACKS, () => dropping);
		const delivery = `MSG orders 1 ${ACKS}1.1.1.0.0 2\r\nhi\r\n`;
		const whileDropping = filter.reply(Buffer.from(delivery)).toString();

		dropping = false;
		const afterwards = filter.reply(Buffer.from(delivery)).toString();

		expect([whileDropping, afterwards]).toEqual(["", delivery]);
	});

	it("passes every request", () => {
		const request = `PUB ${ACKS}1.1.1.0.0 3\r\n+OK\r\n`;

		expect(
			dropNatsDeliveries(ACKS).request(Buffer.from(request)).toString(),
		).toBe(request);
	});
});
