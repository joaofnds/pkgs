import { describe, expect, it } from "bun:test";

import { anError } from "../test-support/an-error";
import { Event } from "./event";
import { EventId } from "./event-id";
import { InvalidDeliveryError } from "./invalid-delivery-error";
import { Topic } from "./topic";

describe(Event, () => {
	const props = {
		topic: new Topic("orders"),
		payload: { total: 42 },
		id: new EventId({ producer: "billing", value: "order-42" }),
		deliveryCount: 1,
		dispatchedAt: new Date(0),
	};

	it("carries its id and the producer that gave it", () => {
		expect(new Event(props)).toMatchObject({
			id: "order-42",
			producer: "billing",
		});
	});

	describe("when its delivery count is no count of deliveries", () => {
		it.each([0, 1.5, Number.MAX_SAFE_INTEGER + 1])(
			"refuses a count of %p",
			(deliveryCount) => {
				expect(() => new Event({ ...props, deliveryCount })).toThrow(
					anError(InvalidDeliveryError, { field: "count" }),
				);
			},
		);
	});

	describe("when its dispatch date is invalid", () => {
		it("refuses it", () => {
			expect(
				() => new Event({ ...props, dispatchedAt: new Date(Number.NaN) }),
			).toThrow(anError(InvalidDeliveryError, { field: "dispatch date" }));
		});
	});
});
