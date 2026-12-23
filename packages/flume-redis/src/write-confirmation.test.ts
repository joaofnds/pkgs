import { beforeEach, describe, expect, it } from "bun:test";
import { EventId, PublishUnknownError, SystemClock } from "@joaofnds/flume";
import { elapsed } from "@joaofnds/flume-test-support";
import { rejectionOf } from "./test-support/rejection-of";
import { WriteConfirmation } from "./write-confirmation";

const systemClock = new SystemClock();
const eventId = new EventId({ producer: "billing", value: "e-1" });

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

	function turn(): Promise<void> {
		return elapsed(0, systemClock);
	}

	it("asks once for the writes answered in one turn", async () => {
		const confirmed = Promise.all([
			confirmation.confirmed(eventId),
			confirmation.confirmed(eventId),
		]);
		await turn();
		const asked = questions.length;

		questions[0]?.resolve(true);
		await confirmed;

		expect(asked).toBe(1);
	});

	it("rejects as unknown when the writes were not confirmed in time", async () => {
		const rejection = rejectionOf(confirmation.confirmed(eventId));
		await turn();

		questions[0]?.resolve(false);

		expect(await rejection).toEqual(
			new PublishUnknownError("deadline", eventId),
		);
	});

	describe("while a question waits for its answer", () => {
		let first: Promise<void>;

		beforeEach(async () => {
			first = confirmation.confirmed(eventId);
			await turn();
		});

		it("asks once for every later write, and only after that answer", async () => {
			const second = confirmation.confirmed(eventId);
			await turn();
			const third = confirmation.confirmed(eventId);
			await turn();
			const askedMeanwhile = questions.length;

			questions[0]?.resolve(true);
			await first;
			await turn();
			questions[1]?.resolve(true);
			await Promise.all([second, third]);

			expect([askedMeanwhile, questions.length]).toEqual([1, 2]);
		});

		it("leaves later writes unconfirmed when the question fails, and asks again for the next", async () => {
			const broken = new Error("read ECONNRESET");
			const failures = Promise.all([
				rejectionOf(first),
				rejectionOf(confirmation.confirmed(eventId)),
			]);

			questions[0]?.reject(broken);

			expect(await failures).toEqual([broken, broken]);

			const next = confirmation.confirmed(eventId);
			await turn();
			questions[1]?.resolve(true);

			expect(await next).toBeUndefined();
		});
	});
});
