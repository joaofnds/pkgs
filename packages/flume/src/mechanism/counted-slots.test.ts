import { describe, expect, it } from "bun:test";

import { acks } from "../test-support/acks";
import { heldOrdersDelivery } from "../test-support/held-orders-delivery";
import { neverReturns } from "../test-support/never-returns";
import { nextTurn } from "../test-support/next-turn";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { CountedSlots } from "./counted-slots";

describe(CountedSlots, () => {
	it("has every slot free before a delivery takes one", () => {
		const slots = new CountedSlots(4);

		expect(slots.free).toBe(4);
	});

	it("holds a slot while the handler of its delivery runs", () => {
		const slots = new CountedSlots(4);

		slots.run(heldOrdersDelivery(), neverReturns);

		expect(slots.free).toBe(3);
	});

	it("frees the slot of a delivery whose acknowledgement the broker has yet to confirm", () => {
		const slots = new CountedSlots(4);

		slots.run(heldOrdersDelivery(), acks);

		expect(slots.free).toBe(4);
	});

	it("frees one slot for an acknowledgement sent twice", () => {
		const slots = new CountedSlots(4);
		slots.run(heldOrdersDelivery(), neverReturns);

		slots.run(heldOrdersDelivery(), (msg) =>
			Promise.race([msg.ack(), msg.ack()]),
		);

		expect(slots.free).toBe(3);
	});

	it("frees no slot while twice its slots wait for the broker's confirmation", () => {
		const slots = new CountedSlots(1);

		slots.run(heldOrdersDelivery(), acks);
		slots.run(heldOrdersDelivery(), acks);

		expect(slots.free).toBe(0);
	});

	it("has no slot free while more deliveries run than it has slots", () => {
		const slots = new CountedSlots(1);

		slots.run(heldOrdersDelivery(), neverReturns);
		slots.run(heldOrdersDelivery(), neverReturns);

		expect(slots.free).toBe(0);
	});

	it("frees a slot once the broker confirms one of twice its slots", async () => {
		const slots = new CountedSlots(1);
		const confirmed = heldOrdersDelivery();
		slots.run(confirmed, acks);
		slots.run(heldOrdersDelivery(), acks);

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
		const slots = new CountedSlots(1);

		slots.run(heldOrdersDelivery(), deliver);
		await nextTurn();

		expect(slots.free).toBe(1);
	});

	it("keeps no reader waiting while a slot is free", async () => {
		const slots = new CountedSlots(2);
		slots.run(heldOrdersDelivery(), neverReturns);

		const freed = slots.freed();

		expect(await settlesWithinATurn(freed)).toBe(true);
	});

	it("wakes a reader that waits for a slot once a delivery is acknowledged", async () => {
		const slots = new CountedSlots(1);
		const handled = Promise.withResolvers<void>();
		slots.run(heldOrdersDelivery(), (msg) =>
			handled.promise.then(() => msg.ack()),
		);
		const freed = slots.freed();

		handled.resolve();

		expect(await settlesWithinATurn(freed)).toBe(true);
	});

	it("keeps a reader waiting again once the slot it was woken for is taken", async () => {
		const slots = new CountedSlots(1);
		const handled = Promise.withResolvers<void>();
		slots.run(heldOrdersDelivery(), () => handled.promise);
		const woken = slots.freed();
		handled.resolve();
		await woken;
		slots.run(heldOrdersDelivery(), neverReturns);

		const freed = slots.freed();

		expect(await settlesWithinATurn(freed)).toBe(false);
	});

	it("keeps a reader waiting while every slot is held", async () => {
		const slots = new CountedSlots(1);
		slots.run(heldOrdersDelivery(), neverReturns);

		const freed = slots.freed();

		expect(await settlesWithinATurn(freed)).toBe(false);
	});

	it("keeps a reader waiting while twice its slots wait for the broker's confirmation", async () => {
		const slots = new CountedSlots(1);
		const handled = Promise.withResolvers<void>();
		slots.run(heldOrdersDelivery(), acks);
		slots.run(heldOrdersDelivery(), (msg) =>
			handled.promise.then(() => msg.ack()),
		);
		const freed = slots.freed();

		handled.resolve();

		expect(await settlesWithinATurn(freed)).toBe(false);
	});

	it("stays unsettled while an acknowledgement is unconfirmed", async () => {
		const slots = new CountedSlots(1);
		slots.run(heldOrdersDelivery(), acks);

		const settled = slots.settled();

		expect(await settlesWithinATurn(settled)).toBe(false);
	});

	it("settles once the broker confirms the last acknowledgement", async () => {
		const slots = new CountedSlots(1);
		const delivery = heldOrdersDelivery();
		slots.run(delivery, acks);
		const settled = slots.settled();

		delivery.confirm();

		expect(await settlesWithinATurn(settled)).toBe(true);
	});
});
