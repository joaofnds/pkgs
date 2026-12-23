import { describe, expect, it } from "bun:test";
import { ParkingAddress } from "../domain/parking-address";
import { Topic } from "../domain/topic";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { anError } from "../test-support/an-error";
import { rejectionOf } from "../test-support/rejection-of";
import { unsettlingBinding } from "../test-support/unsettling-binding";
import { FakeDeliveredMessage } from "./fake-delivered-message";

describe("FakeDeliveredMessage", () => {
	it("records no park whose connection drops once the dead letter is stored", async () => {
		const topic = new Topic("orders");
		const delivery = new FakeDeliveredMessage({
			topic,
			id: "1",
			body: new Uint8Array(),
			deliveryCount: 1,
			storedAtMs: 0,
			route: "topic",
			binding: unsettlingBinding,
		});
		const parking = new ParkingAddress({
			topic,
			namespace: "billing",
			subscription: "charge",
		});

		const failure = await rejectionOf(
			delivery.park(parking, new Uint8Array(), new AbortController().signal),
		);

		expect(failure).toEqual(anError(SettlementUnconfirmedError));
		expect(delivery.parked).toBeUndefined();
	});
});
