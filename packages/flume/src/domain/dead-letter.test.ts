import { describe, expect, it } from "bun:test";
import {
	DeadLetter,
	DeliveryMode,
	Envelope,
	EventId,
	FrameTooLargeError,
	InvalidDeadLetterError,
	InvalidEnvelopeError,
	InvalidNameError,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	ParkingAddress,
	ParkingDetails,
	Topic,
	TruncatedDeadLetterError,
} from "../index";
import { anError } from "../test-support/an-error";
import { MAX_METADATA_BYTES } from "./dead-letter";

const eventId = new EventId({ producer: "billing", value: "order-42" });
const destination = new ParkingAddress({
	topic: new Topic("orders"),
	namespace: "billing",
	subscription: "charge",
	delivery: DeliveryMode.Competing,
});
const storedDestination = {
	topic: "orders",
	namespace: "billing",
	subscription: "charge",
	delivery: "competing",
};

function envelopeBytes(payload = Uint8Array.of(1, 2, 3)): Uint8Array {
	return new Envelope({
		id: eventId,
		dispatchedAt: new Date(7),
		payload,
	}).toBytes();
}

function details(overrides: Partial<ParkingDetails> = {}): ParkingDetails {
	return {
		source: { cause: "exhausted" },
		destination,
		deliveryCount: 2,
		parkedAt: new Date(42),
		...overrides,
	};
}

function frame(
	version: number,
	metadata: unknown,
	body: Uint8Array = Uint8Array.of(0xfe),
): Uint8Array {
	const header = new TextEncoder().encode(JSON.stringify(metadata));
	return Uint8Array.of(version, 0, header.length, ...header, ...body);
}

function unreadable(overrides: Record<string, unknown> = {}): unknown {
	return {
		cause: "invalid-envelope",
		brokerId: "7",
		destination: storedDestination,
		deliveryCount: 1,
		parkedAt: 42,
		...overrides,
	};
}

describe(DeadLetter, () => {
	it.each([
		"exhausted",
		"delivery-limit",
		"permanent-failure",
		"retention-deadline",
	] as const)(
		"round-trips a %s dead letter with the event id of its envelope",
		(cause) => {
			const body = envelopeBytes();
			const written = details({ source: { cause } });

			const parsed = DeadLetter.parse(
				new DeadLetter({ body, details: written }).toBytes(),
			);

			expect(parsed.eventId).toEqual(eventId);
			expect(parsed.body).toEqual(body);
			expect(parsed.details).toEqual(written);
		},
	);

	it("round-trips a broadcast destination with its instance id", () => {
		const broadcast = new ParkingAddress({
			topic: new Topic("orders"),
			namespace: "billing",
			subscription: "charge",
			delivery: DeliveryMode.Broadcast,
			instanceId: "0123456789abcdef",
		});

		const parsed = DeadLetter.parse(
			new DeadLetter({
				body: envelopeBytes(),
				details: details({ destination: broadcast }),
			}).toBytes(),
		);

		expect(parsed.details.destination).toEqual(broadcast);
	});

	it.each(["invalid-envelope", "unsupported-envelope-version"] as const)(
		"round-trips an unreadable frame parked as %s with its broker id and no event id",
		(cause) => {
			const written = details({ source: { cause, brokerId: "1718-0" } });

			const parsed = DeadLetter.parse(
				new DeadLetter({ body: Uint8Array.of(2), details: written }).toBytes(),
			);

			expect(parsed.eventId).toBeUndefined();
			expect(parsed.details).toEqual(written);
			expect(parsed.body).toEqual(Uint8Array.of(2));
		},
	);

	it("round-trips the quarantine provenance of an unreadable frame", () => {
		const written = details({
			source: {
				cause: "invalid-envelope",
				brokerId: "7",
				provenance: { position: "619", format: "redis-fields" },
			},
		});

		const parsed = DeadLetter.parse(
			new DeadLetter({ body: Uint8Array.of(2), details: written }).toBytes(),
		);

		expect(parsed.details).toEqual(written);
	});

	it("stores the destination as its names, not as an in-memory key", () => {
		const bytes = new DeadLetter({
			body: envelopeBytes(),
			details: details(),
		}).toBytes();
		const length = new DataView(bytes.buffer).getUint16(1);

		const metadata = JSON.parse(
			new TextDecoder().decode(bytes.subarray(3, 3 + length)),
		);

		expect(metadata).toEqual({
			cause: "exhausted",
			destination: storedDestination,
			deliveryCount: 2,
			parkedAt: 42,
		});
	});

	it.each<[string, Uint8Array, abstract new (...args: never[]) => Error]>([
		["an empty body", new Uint8Array(), InvalidEnvelopeError],
		[
			"a truncated envelope",
			envelopeBytes().subarray(0, 20),
			InvalidEnvelopeError,
		],
		[
			"a body past the live frame bound",
			new Uint8Array(MAX_LIVE_FRAME_BYTES + 1),
			FrameTooLargeError,
		],
	])(
		"refuses a readable dead letter holding %s, naming its body",
		(_, body, cause) => {
			const construct = () => new DeadLetter({ body, details: details() });

			expect(construct).toThrow(
				anError(InvalidDeadLetterError, {
					field: "body",
					cause: anError(cause),
				}),
			);
		},
	);

	it.each<[string, Record<string, unknown>, string]>([
		["an unknown cause", { source: { cause: "expired" } }, "source"],
		["a missing source", { source: undefined }, "source"],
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
			"a missing broker id",
			{ source: { cause: "invalid-envelope" } },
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
		[
			"an unknown quarantine format",
			{
				source: {
					cause: "invalid-envelope",
					brokerId: "7",
					provenance: { position: "7", format: "kafka-record" },
				},
			},
			"quarantine provenance",
		],
		[
			"a destination that is not a parking address",
			{ destination: "orders parking" },
			"destination",
		],
		["a delivery count of 0", { deliveryCount: 0 }, "delivery count"],
		["a fractional delivery count", { deliveryCount: 1.5 }, "delivery count"],
		[
			"a delivery count past the safe integers",
			{ deliveryCount: 2 ** 53 },
			"delivery count",
		],
		["an invalid parked time", { parkedAt: new Date(Number.NaN) }, "parked at"],
		["a parked time that is not a date", { parkedAt: 42 }, "parked at"],
	])("refuses %s at construction", (_, invalid, field) => {
		const construct = () =>
			new DeadLetter({
				body: Uint8Array.of(2),
				details: { ...details(), ...invalid } as ParkingDetails,
			});

		expect(construct).toThrow(anError(InvalidDeadLetterError, { field }));
	});

	it("refuses metadata past its frame bound at construction", () => {
		const construct = () =>
			new DeadLetter({
				body: new Uint8Array(),
				details: details({
					source: {
						cause: "invalid-envelope",
						brokerId: "7".repeat(MAX_METADATA_BYTES),
					},
				}),
			});

		expect(construct).toThrow(
			anError(FrameTooLargeError, { maximum: MAX_METADATA_BYTES }),
		);
	});

	it("parks an unreadable frame past the live frame bound", () => {
		const body = new Uint8Array(MAX_LIVE_FRAME_BYTES + 1);

		const parked = new DeadLetter({
			body,
			details: details({
				source: { cause: "invalid-envelope", brokerId: "7" },
			}),
		});

		expect(DeadLetter.parse(parked.toBytes()).body).toEqual(body);
	});

	describe("with quarantine provenance", () => {
		function quarantined(body: Uint8Array): DeadLetter {
			return new DeadLetter({
				body,
				details: details({
					source: {
						cause: "invalid-envelope",
						brokerId: "7",
						provenance: { position: "7", format: "native-body" },
					},
				}),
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

	describe("with a maximum-sized quarantined record and the longest broadcast destination", () => {
		const member = new ParkingAddress({
			topic: new Topic("t".repeat(128)),
			namespace: "n".repeat(64),
			subscription: "s".repeat(64),
			delivery: DeliveryMode.Broadcast,
			instanceId: "f".repeat(16),
		});
		const position = String(Number.MAX_SAFE_INTEGER);
		const body = new Uint8Array(MAX_LIVE_FRAME_BYTES + 512).fill(0xfe);
		const written = details({
			source: {
				cause: "invalid-envelope",
				brokerId: position,
				provenance: { position, format: "native-body" },
			},
			destination: member,
			deliveryCount: 1,
		});

		it("fits the record within the parking frame bound", () => {
			const bytes = new DeadLetter({ body, details: written }).toBytes();

			expect(bytes.length).toBeLessThanOrEqual(MAX_PARKING_FRAME_BYTES);
		});

		it("round-trips the record's details and body", () => {
			const parked = DeadLetter.parse(
				new DeadLetter({ body, details: written }).toBytes(),
			);

			expect(parked.details).toEqual(written);
			expect(parked.body).toEqual(body);
		});
	});

	it("preserves a non-UTF-8 unreadable body byte for byte", () => {
		const body = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);

		const parsed = DeadLetter.parse(
			new DeadLetter({
				body,
				details: details({
					source: { cause: "invalid-envelope", brokerId: "7" },
				}),
			}).toBytes(),
		);

		expect(parsed.body).toEqual(body);
	});

	it.each([
		["a version 3 frame", frame(3, unreadable()), "version"],
		[
			"metadata that is not an object",
			frame(4, ["invalid-envelope"]),
			"metadata",
		],
		["metadata that is null", frame(4, null), "metadata"],
		[
			"a delivery count that is not a number",
			frame(4, unreadable({ deliveryCount: "1" })),
			"metadata",
		],
		[
			"a parked time that is not a number",
			frame(4, unreadable({ parkedAt: "42" })),
			"metadata",
		],
		[
			"a fractional parked time",
			frame(4, unreadable({ parkedAt: 42.5 })),
			"metadata",
		],
		[
			"a parked time past the date range",
			frame(4, unreadable({ parkedAt: 8.64e15 + 1 })),
			"parked at",
		],
		["an unknown cause", frame(4, unreadable({ cause: "expired" })), "source"],
		[
			"a broker id on a readable record",
			frame(4, unreadable({ cause: "exhausted" }), envelopeBytes()),
			"source",
		],
		[
			"a provenance on a readable record",
			frame(
				4,
				{
					...(unreadable({ cause: "permanent-failure" }) as object),
					brokerId: undefined,
					provenance: { position: "7", format: "native-body" },
				},
				envelopeBytes(),
			),
			"source",
		],
		[
			"a broker id that is not text",
			frame(4, unreadable({ brokerId: 7 })),
			"metadata",
		],
		[
			"a provenance that is not an object",
			frame(4, unreadable({ provenance: ["7", "native-body"] })),
			"quarantine provenance",
		],
		[
			"a destination that is not an object",
			frame(4, unreadable({ destination: "orders parking" })),
			"destination",
		],
		[
			"a readable record whose body is not an envelope",
			frame(4, {
				...(unreadable() as object),
				cause: "exhausted",
				brokerId: undefined,
			}),
			"body",
		],
	])("refuses %s", (_, bytes, field) => {
		expect(() => DeadLetter.parse(bytes)).toThrow(
			anError(InvalidDeadLetterError, { field }),
		);
	});

	it("refuses a destination whose names break the name rule, with the name error as cause", () => {
		const bytes = frame(
			4,
			unreadable({
				destination: { ...storedDestination, namespace: "Billing" },
			}),
		);

		expect(() => DeadLetter.parse(bytes)).toThrow(
			anError(InvalidDeadLetterError, {
				field: "destination",
				cause: anError(InvalidNameError, { kind: "namespace" }),
			}),
		);
	});

	it("rejects a frame too short to hold its header", () => {
		expect(() => DeadLetter.parse(new Uint8Array([0, 0]))).toThrow(
			anError(TruncatedDeadLetterError, { length: 2 }),
		);
	});

	it("rejects a frame whose declared metadata length overruns the buffer", () => {
		const overrun = new Uint8Array([4, 0, 9, 1, 2]);

		expect(() => DeadLetter.parse(overrun)).toThrow(
			anError(TruncatedDeadLetterError, { length: 5 }),
		);
	});
});
