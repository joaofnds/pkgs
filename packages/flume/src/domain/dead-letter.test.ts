import { describe, expect, it } from "bun:test";

import { SubscriptionAddress } from "../adapter";
import {
	EventId,
	FrameTooLargeError,
	InvalidDeadLetterError,
	InvalidEnvelopeError,
	InvalidNameError,
	Topic,
	TruncatedDeadLetterError,
	UnsupportedDeadLetterVersionError,
} from "../index";
import { anError } from "../test-support/an-error";
import { deadLetterFrame } from "../test-support/dead-letter-frame";
import { envelopeBytes } from "../test-support/envelope-bytes";
import { metadataFrame } from "../test-support/metadata-frame";
import { parkingDetails } from "../test-support/parking-details";
import { unreadableMetadata } from "../test-support/unreadable-metadata";
import { DeadLetter, ParkingDetails } from "./dead-letter";
import { Envelope } from "./envelope";
import { MAX_LIVE_FRAME_BYTES, MAX_PARKING_FRAME_BYTES } from "./frame-limits";

const eventId = new EventId({ producer: "billing", value: "order-42" });
const destination = new SubscriptionAddress({
	topic: new Topic("orders"),
	namespace: "billing",
	name: "charge",
});
const storedDestination = {
	topic: "orders",
	namespace: "billing",
	subscription: "charge",
};

describe(DeadLetter, () => {
	it.each([
		"exhausted",
		"delivery-limit",
		"permanent-failure",
		"codec-failure",
		"retention-deadline",
	] as const)(
		"round-trips a %s dead letter with the event id of its envelope",
		(cause) => {
			const body = envelopeBytes(eventId);
			const written = parkingDetails(destination, { source: { cause } });

			const parsed = DeadLetter.parse(
				new DeadLetter({ body, details: written }).toBytes(),
			);

			expect(parsed).toEqual(
				expect.objectContaining({
					envelope: Envelope.parse(body),
					body,
					details: written,
				}),
			);
		},
	);

	it.each(["invalid-envelope", "unsupported-envelope-version"] as const)(
		"round-trips an unreadable frame parked as %s with its message id and size, and no event id",
		(cause) => {
			const written = parkingDetails(destination, {
				source: { cause, messageId: "1718-0", size: 1 },
			});

			const parsed = DeadLetter.parse(
				new DeadLetter({ body: Uint8Array.of(2), details: written }).toBytes(),
			);

			expect(parsed).toEqual(
				expect.objectContaining({
					envelope: undefined,
					body: Uint8Array.of(2),
					details: written,
				}),
			);
		},
	);

	it("stores the destination as its names, not as an in-memory key", () => {
		const bytes = new DeadLetter({
			body: envelopeBytes(eventId),
			details: parkingDetails(destination),
		}).toBytes();
		const length = new DataView(bytes.buffer).getUint16(1);

		const metadata: unknown = JSON.parse(
			new TextDecoder().decode(bytes.subarray(3, 3 + length)),
		);

		expect(metadata).toEqual({
			cause: "exhausted",
			destination: storedDestination,
			deliveryCount: 2,
			parkedAt: 42,
		});
	});

	it("parks an unreadable frame past the live frame bound", () => {
		const body = new Uint8Array(MAX_LIVE_FRAME_BYTES + 1);

		const parked = new DeadLetter({
			body,
			details: parkingDetails(destination, {
				source: {
					cause: "invalid-envelope",
					messageId: "7",
					size: MAX_LIVE_FRAME_BYTES + 1,
				},
			}),
		});

		expect(DeadLetter.parse(parked.toBytes()).body).toEqual(body);
	});

	it("preserves a non-UTF-8 unreadable body byte for byte", () => {
		const body = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);

		const parsed = DeadLetter.parse(
			new DeadLetter({
				body,
				details: parkingDetails(destination, {
					source: { cause: "invalid-envelope", messageId: "7", size: 4 },
				}),
			}).toBytes(),
		);

		expect(parsed.body).toEqual(body);
	});

	it("round-trips an unreadable message without a body", () => {
		const letter = new DeadLetter({
			body: new Uint8Array(),
			details: parkingDetails(destination, {
				source: { cause: "invalid-envelope", messageId: "7", size: 0 },
			}),
		});

		expect(DeadLetter.parse(letter.toBytes())).toEqual(letter);
	});

	it("reads a destination parked with the delivery mode and instance its address once carried", () => {
		const bytes = deadLetterFrame(
			4,
			unreadableMetadata(storedDestination, {
				destination: {
					...storedDestination,
					delivery: "broadcast",
					instanceId: "0000000000000001",
				},
			}),
		);

		expect(DeadLetter.parse(bytes).details.destination).toEqual(destination);
	});

	describe("for an unreadable record", () => {
		const SIZE = 100_000;
		const details = parkingDetails(destination, {
			source: { cause: "invalid-envelope", messageId: "7", size: SIZE },
		});
		const room =
			MAX_PARKING_FRAME_BYTES -
			new DeadLetter({ body: new Uint8Array(), details }).toBytes().length;

		it("keeps the whole of a body that fills the parking frame", () => {
			const body = new Uint8Array(room).fill(1);

			const parked = new DeadLetter({ body, details });

			expect(parked.toBytes().length).toBe(MAX_PARKING_FRAME_BYTES);
			expect(DeadLetter.parse(parked.toBytes()).body).toEqual(body);
		});

		describe("when its body is larger than the parking frame", () => {
			it("keeps the bytes that fit and the size of the whole", () => {
				const body = new Uint8Array(SIZE).fill(1, 0, room);

				const parked = DeadLetter.parse(
					new DeadLetter({ body, details }).toBytes(),
				);

				expect(parked).toEqual(
					expect.objectContaining({
						body: new Uint8Array(room).fill(1),
						size: SIZE,
					}),
				);
			});
		});
	});

	describe("with a maximum-sized quarantined record and the longest destination", () => {
		const member = new SubscriptionAddress({
			topic: new Topic("t".repeat(128)),
			namespace: "n".repeat(64),
			name: "s".repeat(64),
		});
		const position = String(Number.MAX_SAFE_INTEGER);
		const body = new Uint8Array(MAX_LIVE_FRAME_BYTES + 512).fill(0xfe);
		const written = parkingDetails(destination, {
			source: {
				cause: "invalid-envelope",
				messageId: position,
				size: body.length,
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

			expect(parked).toEqual(
				expect.objectContaining({ body, details: written }),
			);
		});
	});

	describe("when a driver writes over the buffer it was read from", () => {
		it("keeps its body", () => {
			const body = envelopeBytes(eventId);
			const received = Buffer.from(
				new DeadLetter({
					body,
					details: parkingDetails(destination),
				}).toBytes(),
			);

			const parsed = DeadLetter.parse(received);
			received.fill(0);

			expect(parsed.body).toEqual(body);
		});
	});

	describe("when a reader writes to the bytes it was given", () => {
		it("keeps its frame", () => {
			const letter = new DeadLetter({
				body: envelopeBytes(eventId),
				details: parkingDetails(destination),
			});

			letter.toBytes().fill(0);

			expect(DeadLetter.parse(letter.toBytes())).toEqual(letter);
		});
	});

	describe("when a readable dead letter's body is unreadable", () => {
		it.each<[string, Uint8Array, abstract new (...args: never[]) => Error]>([
			["an empty body", new Uint8Array(), InvalidEnvelopeError],
			[
				"a truncated envelope",
				envelopeBytes(eventId).subarray(0, 20),
				InvalidEnvelopeError,
			],
			[
				"a body past the live frame bound",
				new Uint8Array(MAX_LIVE_FRAME_BYTES + 1),
				FrameTooLargeError,
			],
		])("refuses %s, naming the body", (_, body, cause) => {
			expect(
				() => new DeadLetter({ body, details: parkingDetails(destination) }),
			).toThrow(
				anError(InvalidDeadLetterError, {
					field: "body",
					cause: anError(cause),
				}),
			);
		});
	});

	describe("when a part breaks its rule", () => {
		it.each<[string, Partial<ParkingDetails>, string]>([
			[
				"an empty message id",
				{ source: { cause: "invalid-envelope", messageId: "", size: 1 } },
				"message id",
			],
			[
				"an ill-formed message id",
				{
					source: {
						cause: "unsupported-envelope-version",
						messageId: "\udc00",
						size: 1,
					},
				},
				"message id",
			],
			[
				"a size smaller than its body",
				{ source: { cause: "invalid-envelope", messageId: "7", size: 0 } },
				"size",
			],
			[
				"a fractional size",
				{ source: { cause: "invalid-envelope", messageId: "7", size: 1.5 } },
				"size",
			],
			["a delivery count of 0", { deliveryCount: 0 }, "delivery count"],
			["a fractional delivery count", { deliveryCount: 1.5 }, "delivery count"],
			[
				"a delivery count past the safe integers",
				{ deliveryCount: 2 ** 53 },
				"delivery count",
			],
			[
				"an invalid parked time",
				{ parkedAt: new Date(Number.NaN) },
				"parked at",
			],
		])("refuses %s at construction", (_, invalid, field) => {
			expect(
				() =>
					new DeadLetter({
						body: Uint8Array.of(2),
						details: parkingDetails(destination, invalid),
					}),
			).toThrow(anError(InvalidDeadLetterError, { field }));
		});
	});

	describe("when its metadata is past its frame bound", () => {
		it("refuses it", () => {
			const metadataBytes = 16_381;
			const details = parkingDetails(destination, {
				source: {
					cause: "invalid-envelope",
					messageId: "7".repeat(metadataBytes),
					size: 0,
				},
			});

			expect(() => new DeadLetter({ body: new Uint8Array(), details })).toThrow(
				anError(FrameTooLargeError, { maximum: metadataBytes }),
			);
		});
	});

	describe("when a frame holds no dead letter it can read", () => {
		it.each([
			[
				"metadata that is not an object",
				deadLetterFrame(4, ["invalid-envelope"]),
				"metadata",
			],
			["metadata that is null", deadLetterFrame(4, null), "metadata"],
			[
				"a delivery count that is not a number",
				deadLetterFrame(
					4,
					unreadableMetadata(storedDestination, { deliveryCount: "1" }),
				),
				"metadata",
			],
			[
				"a parked time that is not a number",
				deadLetterFrame(
					4,
					unreadableMetadata(storedDestination, { parkedAt: "42" }),
				),
				"metadata",
			],
			[
				"a fractional parked time",
				deadLetterFrame(
					4,
					unreadableMetadata(storedDestination, { parkedAt: 42.5 }),
				),
				"metadata",
			],
			[
				"a parked time past the date range",
				deadLetterFrame(
					4,
					unreadableMetadata(storedDestination, { parkedAt: 8.64e15 + 1 }),
				),
				"parked at",
			],
			[
				"an unknown cause",
				deadLetterFrame(
					4,
					unreadableMetadata(storedDestination, { cause: "expired" }),
				),
				"source",
			],
			[
				"a message id on a readable record",
				deadLetterFrame(
					4,
					unreadableMetadata(storedDestination, {
						cause: "exhausted",
						size: undefined,
					}),
					envelopeBytes(eventId),
				),
				"source",
			],
			[
				"a size on a readable record",
				deadLetterFrame(
					4,
					unreadableMetadata(storedDestination, {
						cause: "exhausted",
						messageId: undefined,
					}),
					envelopeBytes(eventId),
				),
				"source",
			],
			[
				"a message id that is not text",
				deadLetterFrame(
					4,
					unreadableMetadata(storedDestination, { messageId: 7 }),
				),
				"message id",
			],
			[
				"a size that is not a number",
				deadLetterFrame(
					4,
					unreadableMetadata(storedDestination, { size: "1" }),
				),
				"size",
			],
			[
				"a destination that is not an object",
				deadLetterFrame(
					4,
					unreadableMetadata(storedDestination, {
						destination: "orders parking",
					}),
				),
				"destination",
			],
			[
				"a readable record whose body is not an envelope",
				deadLetterFrame(4, {
					...unreadableMetadata(storedDestination),
					cause: "exhausted",
					messageId: undefined,
					size: undefined,
				}),
				"body",
			],
		])("refuses %s", (_, bytes, field) => {
			expect(() => DeadLetter.parse(bytes)).toThrow(
				anError(InvalidDeadLetterError, { field }),
			);
		});
	});

	describe("when another version wrote it", () => {
		it.each([3, 5])("refuses version %d, naming it", (version) => {
			const frame = metadataFrame({
				version,
				metadata: new Uint8Array(),
				body: Uint8Array.of(0xfe),
			});

			expect(() => DeadLetter.parse(frame)).toThrow(
				anError(UnsupportedDeadLetterVersionError, { version }),
			);
		});
	});

	describe("when its metadata cannot be decoded", () => {
		const encoder = new TextEncoder();
		const body = Uint8Array.of(0xfe);

		it("refuses metadata that is not JSON, with the parse error as cause", () => {
			const frame = metadataFrame({
				version: 4,
				metadata: encoder.encode("{"),
				body,
			});

			expect(() => DeadLetter.parse(frame)).toThrow(
				anError(InvalidDeadLetterError, {
					field: "metadata",
					cause: anError(SyntaxError),
				}),
			);
		});

		it("refuses metadata that is not UTF-8, with the decoding error as cause", () => {
			const metadata = encoder.encode(
				JSON.stringify(unreadableMetadata(storedDestination)),
			);

			metadata[metadata.indexOf("7".charCodeAt(0))] = 0xff;

			expect(() =>
				DeadLetter.parse(metadataFrame({ version: 4, metadata, body })),
			).toThrow(
				anError(InvalidDeadLetterError, {
					field: "metadata",
					cause: anError(TypeError),
				}),
			);
		});

		it("refuses a frame that ends after its header", () => {
			const frame = metadataFrame({
				version: 4,
				metadata: new Uint8Array(),
				body: new Uint8Array(),
			});

			expect(() => DeadLetter.parse(frame)).toThrow(
				anError(InvalidDeadLetterError, {
					field: "metadata",
					cause: anError(SyntaxError),
				}),
			);
		});
	});

	describe("when a name in its destination breaks the name rule", () => {
		it("refuses it, with the name error as cause", () => {
			const bytes = deadLetterFrame(
				4,
				unreadableMetadata(storedDestination, {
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
	});

	describe("when the frame is cut short", () => {
		it("rejects one too short to hold its header", () => {
			expect(() => DeadLetter.parse(new Uint8Array([0, 0]))).toThrow(
				anError(TruncatedDeadLetterError, { length: 2 }),
			);
		});

		it("rejects one whose declared metadata length overruns the buffer", () => {
			const overrun = new Uint8Array([4, 0, 9, 1, 2]);

			expect(() => DeadLetter.parse(overrun)).toThrow(
				anError(TruncatedDeadLetterError, { length: 5 }),
			);
		});
	});
});
