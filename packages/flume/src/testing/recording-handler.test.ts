import { beforeEach, describe, expect, it } from "bun:test";
import { orderEvent } from "../test-support/order-event";
import { outcomeOf } from "../test-support/outcome-of";
import { rejectionOf } from "../test-support/rejection-of";
import { RecordingHandler } from "./recording-handler";

describe(RecordingHandler, () => {
	let handler: RecordingHandler;

	beforeEach(() => {
		handler = new RecordingHandler();
	});

	it("records the payloads it handles in order", async () => {
		await handler.handle(orderEvent("one"));
		await handler.handle(orderEvent("two"));

		expect(handler.payloads()).toEqual(["one", "two"]);
	});

	it("records an event it fails", async () => {
		handler.fail();

		await rejectionOf(handler.handle(orderEvent("one")));

		expect(handler.payloads()).toEqual(["one"]);
	});

	it("handles events again once it succeeds", async () => {
		handler.fail();

		handler.succeed();

		expect(await outcomeOf(handler.handle(orderEvent("one")))).toBeUndefined();
	});

	describe("reset", () => {
		it("forgets the events it recorded", async () => {
			await handler.handle(orderEvent("one"));

			handler.reset();

			expect(handler.events).toEqual([]);
		});

		it("handles events again", async () => {
			handler.fail();

			handler.reset();

			expect(
				await outcomeOf(handler.handle(orderEvent("one"))),
			).toBeUndefined();
		});
	});
});
