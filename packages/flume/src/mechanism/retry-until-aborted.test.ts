import { beforeEach, describe, expect, it } from "bun:test";
import { elapse } from "../test-support/elapse";
import { nextTurn } from "../test-support/event-loop-turn";
import { rejectionOf } from "../test-support/rejection-of";
import { ScriptedDials } from "../test-support/scripted-dials";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { retryUntilAborted } from "./retry-until-aborted";

describe(retryUntilAborted, () => {
	const refused = new Error("connect ECONNREFUSED");
	const reset = new Error("read ECONNRESET");
	const wrongPassword = new Error("WRONGPASS");
	const middleJitter = 0.5;
	let clock: FakeClock;
	let server: ScriptedDials;
	let failures: unknown[];
	let closing: AbortController;

	let retrying: Parameters<typeof retryUntilAborted<string>>[0];

	beforeEach(() => {
		clock = new FakeClock();
		server = new ScriptedDials();
		failures = [];
		closing = new AbortController();
		retrying = {
			attempt: server.dial,
			isPermanent: (cause) => cause === wrongPassword,
			failed: (cause) => failures.push(cause),
			clock,
			random: new FakeRandom(middleJitter),
			signal: closing.signal,
		};
	});

	it("resolves with what the first attempt produces", async () => {
		server.answers("session");

		expect(await retryUntilAborted(retrying)).toBe("session");
	});

	it("tries again after a delay that doubles with each failure", async () => {
		server.fails(refused, refused, refused);
		server.answers("session");
		const connected = retryUntilAborted(retrying);
		await nextTurn();

		const dialsAfterEach125Ms = await server.dialsAfterEach({
			clock,
			steps: 7,
			stepMs: 125,
		});

		expect(dialsAfterEach125Ms).toEqual([2, 2, 3, 3, 3, 3, 4]);
		expect(await connected).toBe("session");
	});

	it("waits the whole delay before it tries again", async () => {
		server.fails(refused);
		void rejectionOf(retryUntilAborted(retrying));
		await nextTurn();

		await elapse(clock, 124);

		expect(server.dials).toBe(1);
	});

	it("reports each failure it tries again after", async () => {
		server.fails(refused, reset);
		server.answers("session");

		const connected = retryUntilAborted(retrying);
		await nextTurn();
		await elapse(clock, 125);
		clock.advance(250);
		await connected;

		expect(failures).toEqual([refused, reset]);
	});

	describe("when a failure is permanent", () => {
		beforeEach(() => server.fails(wrongPassword));

		it("rejects with it", async () => {
			expect(await rejectionOf(retryUntilAborted(retrying))).toBe(
				wrongPassword,
			);
		});

		it("reports nothing, since its caller has it", async () => {
			await rejectionOf(retryUntilAborted(retrying));

			expect(failures).toEqual([]);
		});
	});

	describe("when its signal aborts", () => {
		const closed = new Error("closed");

		it("never tries once aborted", async () => {
			closing.abort(closed);

			const rejection = await rejectionOf(retryUntilAborted(retrying));

			expect([rejection, server.dials]).toEqual([closed, 0]);
		});

		it("rejects at once during a delay, leaving no timer", async () => {
			server.fails(refused);
			const rejection = rejectionOf(retryUntilAborted(retrying));
			await nextTurn();

			closing.abort(closed);

			expect(await rejection).toBe(closed);
			expect(clock.pendingTimers).toBe(0);
		});

		it("resolves with what an attempt in flight still produces, for its caller to close", async () => {
			const dial = server.holds();
			const connected = retryUntilAborted(retrying);
			await nextTurn();

			closing.abort(closed);
			dial.resolve("session");

			expect(await connected).toBe("session");
		});

		describe("while an attempt that then fails is in flight", () => {
			let rejection: unknown;

			beforeEach(async () => {
				const dial = server.holds();
				const retried = rejectionOf(retryUntilAborted(retrying));
				await nextTurn();

				closing.abort(closed);
				dial.reject(wrongPassword);
				rejection = await retried;
			});

			it("rejects with its reason", () => {
				expect(rejection).toBe(closed);
			});

			it("reports no failure", () => {
				expect(failures).toEqual([]);
			});
		});
	});
});
