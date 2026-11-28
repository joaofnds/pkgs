import { describe, expect, it } from "bun:test";
import { DeliveryMode, Topic } from "../index";

describe(Topic, () => {
	it("is equal to another topic with the same name", () => {
		expect(new Topic("user.created").equals(new Topic("user.created"))).toBe(
			true,
		);
	});

	it("differs from a topic with another name", () => {
		expect(new Topic("user.created").equals(new Topic("user.deleted"))).toBe(
			false,
		);
	});

	it("retains a namespace exposed through a getter", () => {
		const parking = {
			subscription: "notify",
			delivery: DeliveryMode.Competing,
		};
		Object.defineProperty(parking, "namespace", { get: () => "billing" });

		expect(new Topic("user.created", parking).parking?.namespace).toBe(
			"billing",
		);
	});
});
