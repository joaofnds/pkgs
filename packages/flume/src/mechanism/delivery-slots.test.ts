import { describe, expect, it } from "bun:test";
import { acknowledgeDelivery } from "../test-support/acknowledge-delivery";
import { nextTurn, settlesWithinATurn } from "../test-support/event-loop-turn";
import { heldOrdersDelivery } from "../test-support/held-orders-delivery";
import { neverReturns } from "../test-support/never-returns";
import { DeliverySlots } from "./delivery-slots";

describe(DeliverySlots, () => {
	it("has every slot free before a delivery takes one", () => {
		const slots = new DeliverySlots(4);

		expect(slots.free).toBe(4);
	});

	it("holds a slot while the handler of its delivery runs", () => {
		const slots = new DeliverySlots(4);

		slots.run(heldOrdersDelivery(), neverReturns);

		expect(slots.free).toBe(3);
	});

	it("frees the slot of a delivery whose acknowledgement the broker has yet to confirm", () => {
		const slots = new DeliverySlots(4);

		slots.run(heldOrdersDelivery(), acknowledgeDelivery);

		expect(slots.free).toBe(4);
	});

	it("frees one slot for an acknowledgement sent twice", () => {
		const slots = new DeliverySlots(4);
		slots.run(heldOrdersDelivery(), neverReturns);

		slots.run(heldOrdersDelivery(), (msg) =>
			Promise.race([msg.ack(), msg.ack()]),
		);

		expect(slots.free).toBe(3);
	});

	it("frees no slot while twice its slots wait for the broker's confirmation", () => {
		const slots = new DeliverySlots(1);

		slots.run(heldOrdersDelivery(), acknowledgeDelivery);
		slots.run(heldOrdersDelivery(), acknowledgeDelivery);

		expect(slots.free).toBe(0);
	});

	it("frees a slot once the broker confirms one of twice its slots", async () => {
		const slots = new DeliverySlots(1);
		const confirmed = heldOrdersDelivery();
		slots.run(confirmed, acknowledgeDelivery);
		slots.run(heldOrdersDelivery(), acknowledgeDelivery);

		confirmed.confirm();
		await nextTurn();

		expect(slots.free).toBe(1);
	});

	it.each([
		{ settled: "handed back", deliver: () => Promise.resolve() },
		{
			settled: "left to its lease",
			deliver: () => Promise.reject(new Error("no delivery")),
		},
	])("frees the slot of a delivery that was $settled", async ({ deliver }) => {
		const slots = new DeliverySlots(1);

		slots.run(heldOrdersDelivery(), deliver);
		await nextTurn();

		expect(slots.free).toBe(1);
	});

	it("wakes a reader that waits for a slot once a delivery is acknowledged", async () => {
		const slots = new DeliverySlots(1);
		const handled = Promise.withResolvers<void>();
		slots.run(heldOrdersDelivery(), (msg) =>
			handled.promise.then(() => msg.ack()),
		);
		const freed = slots.freed();

		handled.resolve();

		expect(await settlesWithinATurn(freed)).toBe(true);
	});

	it("keeps a reader waiting while every slot is held", async () => {
		const slots = new DeliverySlots(1);
		slots.run(heldOrdersDelivery(), neverReturns);

		const freed = slots.freed();

		expect(await settlesWithinATurn(freed)).toBe(false);
	});

	it("has not settled while an acknowledgement is unconfirmed", async () => {
		const slots = new DeliverySlots(1);
		slots.run(heldOrdersDelivery(), acknowledgeDelivery);

		const settled = slots.settled();

		expect(await settlesWithinATurn(settled)).toBe(false);
	});

	it("has settled once the broker confirms the last acknowledgement", async () => {
		const slots = new DeliverySlots(1);
		const delivery = heldOrdersDelivery();
		slots.run(delivery, acknowledgeDelivery);
		const settled = slots.settled();

		delivery.confirm();

		expect(await settlesWithinATurn(settled)).toBe(true);
	});
});
