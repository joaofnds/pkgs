import { beforeEach, describe, expect, it } from "bun:test";
import { nextTurn } from "../test-support/event-loop-turn";
import { rejectionOf } from "../test-support/rejection-of";
import { ScriptedDials } from "../test-support/scripted-dials";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { dialUntilConnected } from "./dial-until-connected";

describe(dialUntilConnected, () => {
	const refused = new Error("connect ECONNREFUSED");
	const reset = new Error("read ECONNRESET");
	const wrongPassword = new Error("WRONGPASS");
	const middleJitter = 0.5;
	let clock: FakeClock;
	let server: ScriptedDials;
	let failures: unknown[];
	let closing: AbortController;

	beforeEach(() => {
		clock = new FakeClock();
		server = new ScriptedDials();
		failures = [];
		closing = new AbortController();
	});

	function dialling(): Promise<string> {
		return dialUntilConnected({
			dial: server.dial,
			isPermanent: (cause) => cause === wrongPassword,
			failed: (cause) => failures.push(cause),
			clock,
			random: new FakeRandom(middleJitter),
			signal: closing.signal,
		});
	}

	it("resolves with the connection the first dial opens", async () => {
		server.answers("session");

		expect(await dialling()).toBe("session");
	});

	it("dials again after a delay that doubles with each failure", async () => {
		server.fails(refused, refused, refused);
		server.answers("session");
		const connected = dialling();
		const dialsAfterEach125Ms: number[] = [];
		await nextTurn();

		for (let elapsedMs = 125; elapsedMs <= 875; elapsedMs += 125) {
			clock.advance(125);
			await nextTurn();
			dialsAfterEach125Ms.push(server.dials);
		}

		expect(dialsAfterEach125Ms).toEqual([2, 2, 3, 3, 3, 3, 4]);
		expect(await connected).toBe("session");
	});

	it("waits the whole delay before it dials again", async () => {
		server.fails(refused);
		void rejectionOf(dialling());
		await nextTurn();

		clock.advance(124);
		await nextTurn();

		expect(server.dials).toBe(1);
	});

	it("reports each failure it dials again after", async () => {
		server.fails(refused, reset);
		server.answers("session");
		const connected = dialling();
		await nextTurn();
		clock.advance(125);
		await nextTurn();
		clock.advance(250);
		await connected;

		expect(failures).toEqual([refused, reset]);
	});

	describe("when a failure is permanent", () => {
		beforeEach(() => server.fails(wrongPassword));

		it("rejects with it", async () => {
			expect(await rejectionOf(dialling())).toBe(wrongPassword);
		});

		it("reports nothing, since its caller has it", async () => {
			await rejectionOf(dialling());

			expect(failures).toEqual([]);
		});
	});

	describe("when its signal aborts", () => {
		const closed = new Error("closed");

		it("never dials once aborted", async () => {
			closing.abort(closed);

			const rejection = await rejectionOf(dialling());

			expect([rejection, server.dials]).toEqual([closed, 0]);
		});

		it("rejects at once during a delay, leaving no timer", async () => {
			server.fails(refused);
			const rejection = rejectionOf(dialling());
			await nextTurn();

			closing.abort(closed);

			expect(await rejection).toBe(closed);
			expect(clock.pendingTimers).toBe(0);
		});

		it("resolves with the connection a dial in flight still opens, for its caller to close", async () => {
			const dial = server.holds();
			const connected = dialling();
			await nextTurn();

			closing.abort(closed);
			dial.resolve("session");

			expect(await connected).toBe("session");
		});

		it("rejects with its reason once the dial in flight fails, and reports no failure", async () => {
			const dial = server.holds();
			const rejection = rejectionOf(dialling());
			await nextTurn();

			closing.abort(closed);
			dial.reject(wrongPassword);

			expect(await rejection).toBe(closed);
			expect(failures).toEqual([]);
		});
	});
});
