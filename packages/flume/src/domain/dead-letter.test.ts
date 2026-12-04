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

function frame(version: number, metadata: unknown[]): Uint8Array {
	const header = new TextEncoder().encode(JSON.stringify(metadata));
	return Uint8Array.of(version, 0, header.length, ...header, 0xfe);
}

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

	it.each([
		["permanent-failure", undefined],
		["attempts-exhausted", true],
	] as const)(
		"refuses a %s record whose handler invocation is %p at construction",
		(cause, handlerInvoked) => {
			const construct = () =>
				new DeadLetter({
					body: new Uint8Array(),
					details: {
						source: { cause, eventId: "event" },
						destination: "parking",
						deliveryCount: 1,
						parkedAt: new Date(0),
						handlerInvoked,
					},
				});

			expect(construct).toThrow(InvalidDeadLetterError);
		},
	);

	it("round-trips the original id and body", () => {
		const body = new Uint8Array([10, 20, 30]);

		const parsed = DeadLetter.parse(parked("1718-0", body).toBytes());

		expect(parsed.originalId).toBe("1718-0");
		expect(parsed.body).toEqual(body);
		expect(parsed.details).toEqual(parked("1718-0", body).details);
	});

	it.each(["invalid-envelope", "unsupported-envelope-version"] as const)(
		"round-trips an unreadable frame parked as %s with its broker id and no original id",
		(cause) => {
			const details = {
				source: { cause, brokerId: "1718-0" },
				destination: "orders parking",
				deliveryCount: 1,
				parkedAt: new Date(42),
				handlerInvoked: false,
			};

			const parsed = DeadLetter.parse(
				new DeadLetter({ body: Uint8Array.of(2), details }).toBytes(),
			);

			expect(parsed.originalId).toBeUndefined();
			expect(parsed.details).toEqual(details);
			expect(parsed.body).toEqual(Uint8Array.of(2));
		},
	);

	it("reads a five-field record without guessing whether its handler ran", () => {
		const fixture = frame(3, ["attempts-exhausted", "event", "parking", 6, 42]);

		const parked = DeadLetter.parse(fixture);

		expect(parked.details.handlerInvoked).toBeUndefined();
		expect(parked.originalId).toBe("event");
		expect(parked.body).toEqual(Uint8Array.of(0xfe));
	});

	it.each([
		[
			"a version 2 frame",
			frame(2, ["attempts-exhausted", "event", "parking", 6, 42]),
			"version",
		],
		[
			"a provenance with three fields",
			frame(3, [
				"invalid-envelope",
				"7",
				"parking",
				1,
				42,
				false,
				["g", "7", "native-body"],
			]),
			"quarantine provenance",
		],
		[
			"a replay id on an exhausted record",
			frame(3, ["attempts-exhausted", "event", "parking", 6, 42, false, "r"]),
			"source",
		],
		[
			"a replay id on a permanent failure",
			frame(3, ["permanent-failure", "event", "parking", 1, 42, true, "r"]),
			"source",
		],
	])("refuses %s", (_, bytes, field) => {
		expect(() => DeadLetter.parse(bytes)).toThrow(
			expect.objectContaining({ name: "InvalidDeadLetterError", field }),
		);
	});

	it("quarantines a maximum-sized native record with scoped provenance with its position and format", () => {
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
				provenance: { position, format: "native-body" },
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
		const overrun = new Uint8Array([3, 0, 9, 1, 2]);

		expect(() => DeadLetter.parse(overrun)).toThrow(TruncatedDeadLetterError);
	});
});
