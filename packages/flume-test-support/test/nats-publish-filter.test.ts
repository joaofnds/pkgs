import { describe, expect, it } from "bun:test";

import { MalformedFrameError } from "../src/malformed-frame-error";
import { dropNatsPublishes } from "../src/nats-publish-filter";
import { publishesPast } from "./publishes-past";

const HELD = "$JS.API.CONSUMER.MSG.NEXT.s.held";

describe(dropNatsPublishes, () => {
	it("passes frames that publish elsewhere whole", () => {
		const frames =
			'CONNECT {"verbose":false}\r\nSUB _INBOX.a 1\r\nPUB other _INBOX.a 2\r\nhi\r\nPING\r\n';

		expect(publishesPast(HELD, frames)).toBe(frames);
	});

	it("drops a publish to its subject and keeps the frames around it", () => {
		expect(
			publishesPast(
				HELD,
				`PING\r\nPUB ${HELD} _INBOX.a 9\r\n{"batch"}\r\nPONG\r\n`,
			),
		).toBe("PING\r\nPONG\r\n");
	});

	it("drops a publish with headers to its subject", () => {
		expect(
			publishesPast(
				HELD,
				`HPUB ${HELD} _INBOX.a 12 14\r\nNATS/1.0\r\n\r\nhi\r\nPING\r\n`,
			),
		).toBe("PING\r\n");
	});

	it("drops a publish split across chunks", () => {
		expect(
			publishesPast(
				HELD,
				`PUB ${HELD} _INB`,
				"OX.a 5\r\nab",
				"c\r\n\r\nPING\r\n",
			),
		).toBe("PING\r\n");
	});

	it("passes publishes to its subject once dropping ends, one split across the end included", () => {
		let dropping = true;
		const filter = dropNatsPublishes(HELD, () => dropping);
		const whileDropping = filter
			.request(Buffer.from(`PUB ${HELD} _INBOX.a 2\r\nhi\r\nPUB ${HELD} _IN`))
			.toString();

		dropping = false;
		const afterwards = filter
			.request(Buffer.from("BOX.b 2\r\nok\r\n"))
			.toString();

		expect([whileDropping, afterwards]).toEqual([
			"",
			`PUB ${HELD} _INBOX.b 2\r\nok\r\n`,
		]);
	});

	it("passes every reply", () => {
		const reply = `MSG _INBOX.a 1 ${HELD} 2\r\nhi\r\n`;

		expect(dropNatsPublishes(HELD).reply(Buffer.from(reply)).toString()).toBe(
			reply,
		);
	});

	it("reads a payload by its size, line breaks included", () => {
		const frame = "PUB other 4\r\n\r\n\r\n\r\n";

		expect(publishesPast(HELD, frame, `PUB ${HELD} 4\r\n\r\n\r\n\r\n`)).toBe(
			frame,
		);
	});

	describe("when a publish states no whole size", () => {
		it.each(["1a", "-1", "1.5"])("refuses a size of %s", (size) => {
			expect(() =>
				publishesPast(HELD, `PUB ${HELD} ${size}\r\nhi\r\n`),
			).toThrow(
				expect.objectContaining({
					constructor: MalformedFrameError,
					line: `PUB ${HELD} ${size}`,
				}),
			);
		});
	});
});
