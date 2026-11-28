import { describe, expect, it } from "bun:test";
import {
	DeadLetter,
	DeliveryMode,
	InvalidDeadLetterError,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	Topic,
	TruncatedDeadLetterError,
} from "../index";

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

	it("refuses contradictory host invocation evidence at construction", () => {
		for (const [cause, handlerInvoked] of [
			["permanent-failure", undefined],
			["attempts-exhausted", true],
		] as const) {
			expect(
				() =>
					new DeadLetter({
						body: new Uint8Array(),
						details: {
							source: { cause, eventId: "event" },
							destination: "parking",
							deliveryCount: 1,
							parkedAt: new Date(0),
							handlerInvoked,
						},
					}),
			).toThrow(InvalidDeadLetterError);
		}
	});

	it("round-trips the original id and body", () => {
		const body = new Uint8Array([10, 20, 30]);

		const parsed = DeadLetter.parse(parked("1718-0", body).toBytes());

		expect(parsed.originalId).toBe("1718-0");
		expect(parsed.body).toEqual(body);
		expect(parsed.details).toEqual(parked("1718-0", body).details);
	});

	it("reads an existing five-field parking record without guessing whether its handler ran", () => {
		const metadata = new TextEncoder().encode(
			JSON.stringify(["attempts-exhausted", "event", "parking", 6, 42]),
		);
		const fixture = Uint8Array.of(2, 0, metadata.length, ...metadata, 0xfe);
		const parked = DeadLetter.parse(fixture);
		expect(parked.details.handlerInvoked).toBeUndefined();
		expect(parked.originalId).toBe("event");
		expect(parked.body).toEqual(Uint8Array.of(0xfe));
	});
	it("quarantines a maximum-sized native record with scoped provenance without creating a replay identity", () => {
		const part = "\0".repeat(128);
		const member = new Topic(part, {
			namespace: part,
			subscription: part,
			delivery: DeliveryMode.Broadcast,
			instanceId: part,
		});
		const position = String(Number.MAX_SAFE_INTEGER);
		const body = new Uint8Array(MAX_LIVE_FRAME_BYTES + 512).fill(0xfe);
		const details = {
			source: {
				cause: "invalid-envelope",
				brokerId: position,
				provenance: { generation: part, position, format: "native-body" },
			},
			destination: member.key(),
			deliveryCount: 1,
			parkedAt: new Date(42),
			handlerInvoked: false,
		} as const;
		const bytes = new DeadLetter({ body, details }).toBytes();
		const parked = DeadLetter.parse(bytes);
		expect(bytes.length).toBeLessThanOrEqual(MAX_PARKING_FRAME_BYTES);
		expect(parked.originalId).toBeUndefined();
		expect(parked.details).toEqual(details);
		expect(parked.body).toEqual(body);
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
