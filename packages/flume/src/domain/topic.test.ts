import { describe, expect, it } from "bun:test";

import { Topic } from "../index";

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

	it("refuses a new name from a handler that is not type checked", () => {
		const topic = new Topic("user.created");

		expect(() => Object.assign(topic, { name: "user.deleted" })).toThrow(
			TypeError,
		);
	});
});
