import { describe, expect, it } from "bun:test";

import { FakeTurns, nextTurn, rejectionOf } from "@joaofnds/flume-test-support";
import { FakeClock } from "@joaofnds/flume/testing";
import { RequestError } from "@nats-io/transport-node";

import { RequestsPerTurn } from "./requests-per-turn";
import { FakeRequestWriter } from "./test-support/fake-request-writer";
import { SpyRequests } from "./test-support/spy-requests";

describe(RequestsPerTurn, () => {
	it("sends the requests of a turn in one write, however far apart in it they were made", async () => {
		const writer = new FakeRequestWriter();
		const turns = new FakeTurns();
		const requests = new RequestsPerTurn(writer, turns);
		const first = requests.request("first", "+ACK", { timeout: 1_000 });
		await Promise.resolve();
		const second = requests.request("second", "+ACK", { timeout: 1_000 });
		await Promise.resolve();

		turns.end();
		await Promise.all([first, second]);

		expect(writer.writes).toEqual([["first", "second"]]);
	});

	it("sends a request made after a turn's end at the next one", async () => {
		const writer = new FakeRequestWriter();
		const turns = new FakeTurns();
		const requests = new RequestsPerTurn(writer, turns);
		const first = requests.request("first", "+ACK", { timeout: 1_000 });
		turns.end();
		await first;
		const second = requests.request("second", "+ACK", { timeout: 1_000 });
		await nextTurn();
		const beforeItsEnd = Array.from(writer.writes);

		turns.end();
		await second;

		expect([beforeItsEnd, writer.writes]).toEqual([
			[["first"]],
			[["first"], ["second"]],
		]);
	});

	it("sends a request as it was made", async () => {
		const spy = new SpyRequests();
		const requests = new RequestsPerTurn(spy, new FakeClock());

		await requests.request("$JS.ACK.7", "-NAK", { timeout: 1_000 });

		expect(spy.sent).toEqual([
			{ subject: "$JS.ACK.7", payload: "-NAK", timeout: 1_000 },
		]);
	});

	describe("when the connection refuses a request", () => {
		it("fails it with the connection's own refusal", async () => {
			const denial = new RequestError("denied");
			const requests = new RequestsPerTurn(
				new SpyRequests(() => Promise.reject(denial)),
				new FakeClock(),
			);

			const failure = await rejectionOf(
				requests.request("$JS.ACK.7", "+ACK", { timeout: 1_000 }),
			);

			expect(failure).toBe(denial);
		});
	});
});
