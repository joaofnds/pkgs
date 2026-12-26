import { describe, expect, it } from "bun:test";

import { anError } from "../test-support/an-error";
import { EventId, MAX_EVENT_ID_LENGTH } from "./event-id";
import { InvalidEventIdError } from "./invalid-event-id-error";
import { InvalidNameError } from "./invalid-name-error";

describe(EventId, () => {
	it("keys a namespace producer and an event id", () => {
		const id = new EventId({ producer: "billing.eu", value: "order-42" });

		expect(id.key()).toBe('["billing.eu","order-42"]');
	});

	it("accepts a producer of 64 characters", () => {
		const producer = "a".repeat(64);

		expect(new EventId({ producer, value: "e" }).producer).toBe(producer);
	});

	describe("when its producer is no namespace name", () => {
		it.each([
			["an empty", ""],
			["an uppercase", "Billing"],
			["a colon-bearing", "bill:ing"],
			["a non-ASCII", "facturação"],
			["a 65-character", "a".repeat(65)],
		])("refuses %s producer", (_, producer) => {
			expect(() => new EventId({ producer, value: "e" })).toThrow(
				anError(InvalidNameError, {
					kind: "namespace",
					value: producer,
					maxLength: 64,
				}),
			);
		});
	});

	describe("when its value breaks the event id rule", () => {
		it("says which id it refuses", () => {
			expect(
				() => new EventId({ producer: "billing", value: "order 42" }),
			).toThrow(
				anError(InvalidEventIdError, {
					message:
						'"order 42" is not an event id: it must be 1 to 128 printable ASCII characters (0x21 to 0x7E)',
				}),
			);
		});

		it.each([
			["an empty", ""],
			["a space-bearing", "order 42"],
			["a 129-character", "a".repeat(MAX_EVENT_ID_LENGTH + 1)],
		])("refuses %s event id", (_, value) => {
			expect(() => new EventId({ producer: "billing", value })).toThrow(
				anError(InvalidEventIdError, { id: value, maxLength: 128 }),
			);
		});
	});
});
