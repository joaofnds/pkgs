import { describe, expect, it } from "bun:test";
import {
	DeadLetter,
	DeliveryMode,
	FrameTooLargeError,
	InvalidDeadLetterError,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	ParkingAddress,
	ParkingDetails,
	Topic,
	TruncatedDeadLetterError,
} from "../index";
import { anError } from "../test-support/an-error";
import { MAX_METADATA_BYTES } from "./dead-letter";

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

			expect(construct).toThrow(
				anError(InvalidDeadLetterError, { field: "handler invocation" }),
			);
		},
	);

	it.each<[string, Partial<ParkingDetails>, string]>([
		[
			"an empty event id",
			{ source: { cause: "attempts-exhausted", eventId: "" } },
			"event id",
		],
		[
			"an ill-formed event id",
			{ source: { cause: "permanent-failure", eventId: "\ud800" } },
			"event id",
		],
		[
			"an empty broker id",
			{ source: { cause: "invalid-envelope", brokerId: "" } },
			"broker id",
		],
		[
			"an ill-formed broker id",
			{ source: { cause: "unsupported-envelope-version", brokerId: "\udc00" } },
			"broker id",
		],
		[
			"an empty quarantine position",
			{
				source: {
					cause: "invalid-envelope",
					brokerId: "7",
					provenance: { position: "", format: "native-body" },
				},
			},
			"quarantine provenance",
		],
		[
			"an ill-formed quarantine position",
			{
				source: {
					cause: "invalid-envelope",
					brokerId: "7",
					provenance: { position: "\ud800", format: "redis-fields" },
				},
			},
			"quarantine provenance",
		],
		["an empty destination", { destination: "" }, "destination"],
		["an ill-formed destination", { destination: "\ud800" }, "destination"],
		["a delivery count of 0", { deliveryCount: 0 }, "delivery count"],
		["a fractional delivery count", { deliveryCount: 1.5 }, "delivery count"],
		[
			"a delivery count past the safe integers",
			{ deliveryCount: 2 ** 53 },
			"delivery count",
		],
		["an invalid parked time", { parkedAt: new Date(Number.NaN) }, "parked at"],
	])("refuses %s at construction", (_, invalid, field) => {
		const details: ParkingDetails = {
			source: { cause: "attempts-exhausted", eventId: "event" },
			destination: "orders parking",
			deliveryCount: 2,
			parkedAt: new Date(42),
			...invalid,
		};

		const construct = () => new DeadLetter({ body: new Uint8Array(), details });

		expect(construct).toThrow(anError(InvalidDeadLetterError, { field }));
	});

	it.each([
		["a body", "\0", MAX_LIVE_FRAME_BYTES + 1, MAX_LIVE_FRAME_BYTES],
		["metadata", "\0".repeat(3000), 0, MAX_METADATA_BYTES],
	])(
		"refuses %s past its frame bound at construction",
		(_, eventId, size, maximum) => {
			const construct = () =>
				new DeadLetter({
					body: new Uint8Array(size),
					details: {
						source: { cause: "attempts-exhausted", eventId },
						destination: "orders parking",
						deliveryCount: 2,
						parkedAt: new Date(42),
					},
				});

			expect(construct).toThrow(anError(FrameTooLargeError, { maximum }));
		},
	);

	it("parks an unreadable frame past the live frame bound", () => {
		const body = new Uint8Array(MAX_LIVE_FRAME_BYTES + 1);

		const parked = new DeadLetter({
			body,
			details: {
				source: { cause: "invalid-envelope", brokerId: "7" },
				destination: "orders parking",
				deliveryCount: 1,
				parkedAt: new Date(42),
				handlerInvoked: false,
			},
		});

		expect(DeadLetter.parse(parked.toBytes()).body).toEqual(body);
	});

	describe("with quarantine provenance", () => {
		function quarantined(body: Uint8Array): DeadLetter {
			return new DeadLetter({
				body,
				details: {
					source: {
						cause: "invalid-envelope",
						brokerId: "7",
						provenance: { position: "7", format: "native-body" },
					},
					destination: "orders parking",
					deliveryCount: 1,
					parkedAt: new Date(42),
					handlerInvoked: false,
				},
			});
		}
		const fill =
			MAX_PARKING_FRAME_BYTES - quarantined(new Uint8Array()).toBytes().length;

		it("writes a frame exactly at the parking frame bound", () => {
			const parkedFrame = quarantined(new Uint8Array(fill)).toBytes();

			expect(parkedFrame.length).toBe(MAX_PARKING_FRAME_BYTES);
		});

		it("refuses a body one byte past the parking frame bound", () => {
			expect(() => quarantined(new Uint8Array(fill + 1))).toThrow(
				anError(FrameTooLargeError, { size: fill + 1, maximum: fill }),
			);
		});
	});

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
		[
			"a quarantine position that is not text",
			frame(3, [
				"invalid-envelope",
				"7",
				"parking",
				1,
				42,
				false,
				[["7"], "native-body"],
			]),
			"quarantine provenance",
		],
		[
			"an event id that is not text",
			frame(3, ["attempts-exhausted", 7, "parking", 6, 42]),
			"metadata",
		],
		[
			"a destination that is not text",
			frame(3, ["attempts-exhausted", "event", 7, 6, 42]),
			"metadata",
		],
		[
			"a delivery count that is not a number",
			frame(3, ["attempts-exhausted", "event", "parking", "6", 42]),
			"metadata",
		],
		[
			"a parked time that is not a number",
			frame(3, ["attempts-exhausted", "event", "parking", 6, "42"]),
			"metadata",
		],
		[
			"a fractional parked time",
			frame(3, ["attempts-exhausted", "event", "parking", 6, 42.5]),
			"metadata",
		],
		[
			"a parked time past the date range",
			frame(3, ["attempts-exhausted", "event", "parking", 6, 8.64e15 + 1]),
			"parked at",
		],
		[
			"a handler invocation that is not a boolean",
			frame(3, ["attempts-exhausted", "event", "parking", 6, 42, "no"]),
			"metadata",
		],
	])("refuses %s", (_, bytes, field) => {
		expect(() => DeadLetter.parse(bytes)).toThrow(
			anError(InvalidDeadLetterError, { field }),
		);
	});

	it("quarantines a maximum-sized native record with scoped provenance with its position and format", () => {
		const member = new ParkingAddress({
			topic: new Topic("t".repeat(128)),
			namespace: "n".repeat(64),
			subscription: "s".repeat(64),
			delivery: DeliveryMode.Broadcast,
			instanceId: "\0".repeat(128),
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
			anError(TruncatedDeadLetterError, { length: 2 }),
		);
	});

	it("rejects a frame whose declared id length overruns the buffer", () => {
		const overrun = new Uint8Array([3, 0, 9, 1, 2]);

		expect(() => DeadLetter.parse(overrun)).toThrow(
			anError(TruncatedDeadLetterError, { length: 5 }),
		);
	});
});
