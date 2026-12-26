import { beforeEach, describe, expect, it } from "bun:test";

import {
	EmittedEvent,
	EventId,
	PublishUnknownError,
	Topic,
} from "@joaofnds/flume";
import { nextTurn, rejectionOf } from "@joaofnds/flume-test-support";

import { WriteConfirmation } from "./write-confirmation";

const event: EmittedEvent = {
	topic: new Topic("orders"),
	eventId: new EventId({ producer: "billing", value: "e-1" }),
};

describe(WriteConfirmation, () => {
	let questions: PromiseWithResolvers<boolean>[];
	let confirmation: WriteConfirmation;

	beforeEach(() => {
		questions = [];
		confirmation = new WriteConfirmation(() => {
			const question = Promise.withResolvers<boolean>();

			questions.push(question);

			return question.promise;
		});
	});

	it("asks once for the writes answered in one turn", async () => {
		const confirmed = Promise.all([
			confirmation.confirmed(event),
			confirmation.confirmed(event),
		]);
		await nextTurn();
		const asked = questions.length;

		questions[0]?.resolve(true);
		await confirmed;

		expect(asked).toBe(1);
	});

	describe("while a question waits for its answer", () => {
		let first: Promise<void>;

		beforeEach(async () => {
			first = confirmation.confirmed(event);
			await nextTurn();
		});

		it("asks once for every later write, and only after that answer", async () => {
			const second = confirmation.confirmed(event);
			await nextTurn();
			const third = confirmation.confirmed(event);
			await nextTurn();
			const askedMeanwhile = questions.length;

			questions[0]?.resolve(true);
			await first;
			await nextTurn();
			questions[1]?.resolve(true);
			await Promise.all([second, third]);

			expect([askedMeanwhile, questions.length]).toEqual([1, 2]);
		});

		it("asks again for the next write once a question has failed", async () => {
			questions[0]?.reject(new Error("read ECONNRESET"));
			await rejectionOf(first);

			const next = confirmation.confirmed(event);
			await nextTurn();
			questions[1]?.resolve(true);

			expect(await next).toBeUndefined();
		});

		describe("when the question fails", () => {
			it("leaves the later writes unconfirmed", async () => {
				const broken = new Error("read ECONNRESET");
				const failures = Promise.all([
					rejectionOf(first),
					rejectionOf(confirmation.confirmed(event)),
				]);

				questions[0]?.reject(broken);

				expect(await failures).toEqual([broken, broken]);
			});
		});
	});

	describe("when the writes were not confirmed in time", () => {
		it("rejects as unknown", async () => {
			const rejection = rejectionOf(confirmation.confirmed(event));
			await nextTurn();

			questions[0]?.resolve(false);

			expect(await rejection).toEqual(
				new PublishUnknownError("deadline", event),
			);
		});
	});
});
