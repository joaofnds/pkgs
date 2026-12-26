import { describe, expect, it } from "bun:test";

import { Topic } from "../domain/topic";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { anError } from "../test-support/an-error";
import { rejectionOf } from "../test-support/rejection-of";
import { unsettlingBinding } from "../test-support/unsettling-binding";
import { FakeDeliveredMessage } from "./fake-delivered-message";
import { SettlementFaults } from "./settlement-faults";

describe(FakeDeliveredMessage, () => {
	it("records no park whose connection drops once the dead letter is stored", async () => {
		const delivery = new FakeDeliveredMessage({
			topic: new Topic("orders"),
			id: "1",
			body: new Uint8Array(),
			deliveryCount: 1,
			storedAtServerMs: 0,
			route: "topic",
			binding: unsettlingBinding,
			faults: new SettlementFaults(),
		});

		const failure = await rejectionOf(
			delivery.park(new Uint8Array(), new AbortController().signal),
		);

		expect(failure).toEqual(anError(SettlementUnconfirmedError));
		expect(delivery.parked).toBeUndefined();
	});
});
