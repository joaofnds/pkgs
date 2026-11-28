import { describe, expect, it } from "bun:test";
import { DeadLetter, TruncatedDeadLetterError } from "../index";

describe(DeadLetter, () => {
	function parked(originalId: string, body: Uint8Array): DeadLetter {
		return new DeadLetter({
			body,
			details: {
				source: { cause: "attempts-exhausted", eventId: originalId },
				destination: "orders parking",
				deliveryCount: 2,
				parkedAt: new Date(42),
			},
		});
	}

	it("round-trips the original id and body", () => {
		const body = new Uint8Array([10, 20, 30]);

		const parsed = DeadLetter.parse(parked("1718-0", body).toBytes());

		expect(parsed.originalId).toBe("1718-0");
		expect(parsed.body).toEqual(body);
		expect(parsed.details).toEqual(parked("1718-0", body).details);
	});

	it("preserves a non-UTF-8 body byte for byte", () => {
		const body = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);

		const parsed = DeadLetter.parse(parked("x", body).toBytes());

		expect(parsed.body).toEqual(body);
	});

	it("round-trips an empty body", () => {
		const parsed = DeadLetter.parse(parked("1", new Uint8Array()).toBytes());

		expect(parsed.originalId).toBe("1");
		expect(parsed.body).toEqual(new Uint8Array());
	});

	it("rejects a frame too short to hold its header", () => {
		expect(() => DeadLetter.parse(new Uint8Array([0, 0]))).toThrow(
			TruncatedDeadLetterError,
		);
	});

	it("rejects a frame whose declared id length overruns the buffer", () => {
		const frame = new Uint8Array([2, 0, 9, 1, 2]);

		expect(() => DeadLetter.parse(frame)).toThrow(TruncatedDeadLetterError);
	});
});
