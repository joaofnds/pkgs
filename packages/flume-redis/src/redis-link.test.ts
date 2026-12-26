import { beforeEach, describe, expect, it } from "bun:test";

import { BrokerClosedError } from "@joaofnds/flume";
import { nextTurn, rejectionOf } from "@joaofnds/flume-test-support";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";

import { LoadingServerError } from "./loading-server-error";
import { ReadOnlyServerError } from "./read-only-server-error";
import { LASTING_MS } from "./redial-delay";
import { RedisLink } from "./redis-link";
import { CHECK_INTERVAL_MS } from "./redis-liveness";
import { ServerUnresponsiveError } from "./server-unresponsive-error";
import { FakeRedisClient } from "./test-support/fake-redis-client";
import { passOn } from "./test-support/pass-on";
import { RecordingLinkObserver } from "./test-support/recording-link-observer";

const ANSWER_WITHIN_MS = 10_000;
const FIRST_DELAY_MS = 125;
const unaborted = new AbortController().signal;

describe(RedisLink, () => {
	const client = new FakeRedisClient();
	const refused = new Error("connect ECONNREFUSED");
	const reset = new Error("read ECONNRESET");
	const wrongPassword = new Error("WRONGPASS");
	const middleJitter = 0.5;
	let clock: FakeClock;
	let observer: RecordingLinkObserver;
	let link: RedisLink;

	beforeEach(() => {
		clock = new FakeClock();
		client.reset();
		link = new RedisLink({
			connection: client,
			name: "flume:control",
			clock,
			random: new FakeRandom(middleJitter),
			answerWithinMs: ANSWER_WITHIN_MS,
			isPermanent: (cause) => cause === wrongPassword,
		});
		observer = new RecordingLinkObserver(link);
	});

	describe("connect", () => {
		it("opens the connection", async () => {
			await link.connect(unaborted);

			expect(client.isReady).toBe(true);
		});

		it("dials again after each failed dial, and reports the failure", async () => {
			client.refuseDials(refused);
			const connected = link.connect(unaborted);
			await nextTurn();

			await passOn(clock, FIRST_DELAY_MS);
			await connected;

			expect(observer.events).toEqual([["dialFailed", refused], ["ready"]]);
		});

		it("reads why the last dial failed until one opens the connection", async () => {
			client.refuseDials(reset, refused);
			const connected = link.connect(unaborted);
			await nextTurn();
			await passOn(clock, FIRST_DELAY_MS);
			const whileDown = link.dialFailure;

			await passOn(clock, 2 * FIRST_DELAY_MS);
			await connected;

			expect([whileDown, link.dialFailure]).toEqual([refused, undefined]);
		});

		it("forgets a failed dial once it connects anew", async () => {
			client.refuseDials(refused);
			const abandoned = rejectionOf(link.connect(unaborted));
			await nextTurn();
			await link.close();
			await abandoned;
			client.holdDial();

			void rejectionOf(link.connect(unaborted));

			expect(link.dialFailure).toBeUndefined();
		});

		describe("when a dial fails for good", () => {
			it("rejects with the failure and leaves nothing running", async () => {
				client.refuseDials(wrongPassword);

				const rejection = await rejectionOf(link.connect(unaborted));

				expect({
					rejection,
					dials: client.dials,
					pendingTimers: clock.pendingTimers,
				}).toEqual({ rejection: wrongPassword, dials: 1, pendingTimers: 0 });
			});
		});
	});

	describe("connect given a signal", () => {
		const reason = new Error("start deadline");
		let starting: AbortController;

		beforeEach(() => {
			starting = new AbortController();
		});

		describe("that aborts while the link waits to dial again", () => {
			it("rejects with its reason and leaves nothing running", async () => {
				client.refuseDials(refused);
				const rejection = rejectionOf(link.connect(starting.signal));
				await nextTurn();

				starting.abort(reason);

				expect(await rejection).toBe(reason);
				expect([client.dials, clock.pendingTimers]).toEqual([1, 0]);
			});
		});

		describe("that aborts while the server leaves the dial unanswered", () => {
			it("rejects with its reason and closes the connection", async () => {
				client.fallSilentOnceOpen();
				const rejection = rejectionOf(link.connect(starting.signal));
				await nextTurn();

				starting.abort(reason);

				expect(await rejection).toBe(reason);
				expect([client.socketOpen, clock.pendingTimers]).toEqual([false, 0]);
			});
		});

		describe("that aborts as the connection opens", () => {
			it("rejects with its reason and closes the connection", async () => {
				link.onReady(() => starting.abort(reason));

				const rejection = await rejectionOf(link.connect(starting.signal));

				expect({
					rejection,
					socketOpen: client.socketOpen,
					pendingTimers: clock.pendingTimers,
				}).toEqual({ rejection: reason, socketOpen: false, pendingTimers: 0 });
			});
		});

		describe("that had aborted before", () => {
			it("rejects with its reason and never dials", async () => {
				starting.abort(reason);

				const rejection = await rejectionOf(link.connect(starting.signal));

				expect([rejection, client.dials]).toEqual([reason, 0]);
			});
		});

		describe("that aborts once the link is connected", () => {
			it("keeps the connection", async () => {
				await link.connect(starting.signal);

				starting.abort(reason);

				expect(link.isOpen).toBe(true);
			});
		});
	});

	describe("when the connection breaks", () => {
		beforeEach(() => link.connect(unaborted));

		it("dials again at once, and reports the cause and the return", async () => {
			client.drop(reset);

			await nextTurn();

			expect(observer.events).toEqual([["ready"], ["lost", reset], ["ready"]]);
		});

		it("keeps dialling a server that refuses its credentials", async () => {
			client.refuseDials(wrongPassword);
			client.drop(reset);
			await nextTurn();

			await passOn(clock, FIRST_DELAY_MS);

			expect(observer.events).toEqual([
				["ready"],
				["lost", reset],
				["dialFailed", wrongPassword],
				["ready"],
			]);
		});

		it("asks nothing of the server until the connection is open again", async () => {
			const checksBefore = client.checks;
			client.holdDial();
			client.drop(reset);

			await passOn(clock, CHECK_INTERVAL_MS);

			expect(client.checks).toBe(checksBefore);
		});
	});

	describe("when each connection breaks soon after it opened", () => {
		beforeEach(async () => {
			clock.advance(LASTING_MS);
			await link.connect(unaborted);
			client.drop(reset);
			await nextTurn();
		});

		it("waits before it dials again", async () => {
			client.drop(reset);
			await passOn(clock, FIRST_DELAY_MS - 1);
			const dialsWhileWaiting = client.dials;

			await passOn(clock, 1);

			expect({
				dialsWhileWaiting,
				dials: client.dials,
				isReady: client.isReady,
			}).toEqual({ dialsWhileWaiting: 2, dials: 3, isReady: true });
		});

		it("dials no more once the link ends", async () => {
			client.drop(reset);

			await link.end();

			expect([client.dials, clock.pendingTimers]).toEqual([2, 0]);
		});
	});

	describe("when the driver reports an error of a connection still ready", () => {
		it("keeps the connection and reports no loss", async () => {
			await link.connect(unaborted);

			client.emit("error", new Error("unreadable push"));
			await nextTurn();

			expect([client.dials, observer.events]).toEqual([1, [["ready"]]]);
		});
	});

	describe("when the server stops answering", () => {
		beforeEach(async () => {
			await link.connect(unaborted);
			client.fallSilent();
			await passOn(clock, CHECK_INTERVAL_MS);
		});

		it("dials again, and reports what the server left unanswered", async () => {
			await passOn(clock, ANSWER_WITHIN_MS);

			expect(observer.events).toEqual([
				["ready"],
				["lost", new ServerUnresponsiveError(ANSWER_WITHIN_MS)],
				["ready"],
			]);
		});

		it("watches the connection it dialled again", async () => {
			await passOn(clock, ANSWER_WITHIN_MS);
			client.fallSilent();

			await passOn(clock, CHECK_INTERVAL_MS);
			await passOn(clock, ANSWER_WITHIN_MS);

			expect(client.dials).toBe(3);
		});

		it("leaves a connection that breaks first to its own redial", async () => {
			client.drop(reset);
			await nextTurn();

			await passOn(clock, ANSWER_WITHIN_MS);

			expect(client.dials).toBe(2);
		});
	});

	describe("when the server leaves the check of a dial unanswered", () => {
		it("dials again, and reports what the server left unanswered", async () => {
			client.fallSilentOnceOpen();
			void rejectionOf(link.connect(unaborted));
			await nextTurn();

			await passOn(clock, ANSWER_WITHIN_MS);
			await passOn(clock, FIRST_DELAY_MS);

			expect([client.dials, observer.events]).toEqual([
				2,
				[["dialFailed", new ServerUnresponsiveError(ANSWER_WITHIN_MS)]],
			]);
		});
	});

	describe("when the server is loading its dataset", () => {
		it("dials again until it has loaded, and is open only then", async () => {
			client.startLoading();
			const connected = link.connect(unaborted);
			await nextTurn();
			const openWhileLoading = link.isOpen;
			client.finishLoading();

			await passOn(clock, FIRST_DELAY_MS);
			await connected;

			expect({
				openWhileLoading,
				isOpen: link.isOpen,
				events: observer.events,
			}).toEqual({
				openWhileLoading: false,
				isOpen: true,
				events: [["dialFailed", new LoadingServerError()], ["ready"]],
			});
		});

		it("keeps a connection it opened before", async () => {
			await link.connect(unaborted);
			client.startLoading();

			await passOn(clock, CHECK_INTERVAL_MS);

			expect(link.isOpen).toBe(true);
		});
	});

	describe("when the server is a read-only replica", () => {
		it("dials again until it is a primary, and is open only then", async () => {
			client.demote();
			const connected = link.connect(unaborted);
			await nextTurn();
			const openToReplica = link.isOpen;
			client.promote();

			await passOn(clock, FIRST_DELAY_MS);
			await connected;

			expect({
				openToReplica,
				isOpen: link.isOpen,
				dials: client.dials,
				events: observer.events,
			}).toEqual({
				openToReplica: false,
				isOpen: true,
				dials: 2,
				events: [["dialFailed", new ReadOnlyServerError()], ["ready"]],
			});
		});

		it("gives up a connection whose server became one", async () => {
			await link.connect(unaborted);
			client.demote();

			await passOn(clock, CHECK_INTERVAL_MS);

			expect([link.isOpen, observer.events]).toEqual([
				false,
				[
					["ready"],
					["lost", new ReadOnlyServerError()],
					["dialFailed", new ReadOnlyServerError()],
				],
			]);
		});

		it("dials no more once the link ends", async () => {
			client.demote();
			const rejection = rejectionOf(link.connect(unaborted));
			await nextTurn();

			await link.end();

			expect(await rejection).toBeInstanceOf(BrokerClosedError);
			expect([client.socketOpen, clock.pendingTimers]).toEqual([false, 0]);
		});
	});

	describe("end", () => {
		it("closes the connection and leaves nothing running", async () => {
			await link.connect(unaborted);

			await link.end();

			expect([client.socketOpen, clock.pendingTimers]).toEqual([false, 0]);
		});

		it("closes a connection whose check is answered as it ends", async () => {
			client.fallSilentOnceOpen();
			const rejection = rejectionOf(link.connect(unaborted));
			await nextTurn();

			client.answerAgain();
			await link.end();

			expect(await rejection).toBeInstanceOf(BrokerClosedError);
			expect([client.socketOpen, clock.pendingTimers]).toEqual([false, 0]);
		});

		it("reports no loss", async () => {
			await link.connect(unaborted);

			await link.end();

			expect(observer.events).toEqual([["ready"]]);
		});

		describe("while the link waits to dial again", () => {
			it("rejects the connect and leaves nothing running", async () => {
				client.refuseDials(refused);
				const rejection = rejectionOf(link.connect(unaborted));
				await nextTurn();

				await link.end();

				expect(await rejection).toBeInstanceOf(BrokerClosedError);
				expect([client.dials, clock.pendingTimers]).toEqual([1, 0]);
			});
		});

		describe("while a dial is in flight", () => {
			it("resolves only once that dial has closed", async () => {
				const dial = client.holdDial();
				const rejection = rejectionOf(link.connect(unaborted));
				await nextTurn();
				let ended = false;
				const ending = link.end().then(() => {
					ended = true;
				});
				await nextTurn();
				const endedDuringDial = ended;

				dial.resolve();
				await ending;

				expect(await rejection).toBeInstanceOf(BrokerClosedError);
				expect({
					endedDuringDial,
					socketOpen: client.socketOpen,
					isReady: client.isReady,
				}).toEqual({
					endedDuringDial: false,
					socketOpen: false,
					isReady: false,
				});
			});
		});
	});

	describe("close", () => {
		beforeEach(() => link.connect(unaborted));

		it("waits for the server to answer what was sent before", async () => {
			client.fallSilent();
			const closing = link.close();
			await nextTurn();
			const openWhileWaiting = client.socketOpen;

			client.answerAgain();
			await closing;

			expect([openWhileWaiting, client.socketOpen]).toEqual([true, false]);
		});

		it("resolves once the connection breaks, and never dials again", async () => {
			client.fallSilent();
			const closing = link.close();
			await nextTurn();

			client.drop(reset);
			await closing;
			await nextTurn();

			expect([client.dials, clock.pendingTimers]).toEqual([1, 0]);
		});

		it("closes at once a connection it dials again whose handshake the server leaves unanswered", async () => {
			client.fallSilentInHandshakes();
			client.drop(reset);
			await nextTurn();

			await link.close();

			expect([client.socketOpen, clock.pendingTimers]).toEqual([false, 0]);
		});

		it("closes at once a connection it dials again whose check the server leaves unanswered", async () => {
			client.fallSilentOnceOpen();
			client.drop(reset);
			await nextTurn();

			await link.close();

			expect([client.socketOpen, clock.pendingTimers]).toEqual([false, 0]);
		});

		it("asks nothing of the server once the link ended", async () => {
			await link.end();

			await link.close();

			expect(client.pings).toBe(0);
		});

		describe("when it is asked again while it waits for the server", () => {
			it("waits for the same answer", async () => {
				client.fallSilent();
				const closing = link.close();
				await nextTurn();

				const closingAgain = link.close();
				await nextTurn();
				const openWhileWaiting = client.socketOpen;
				client.answerAgain();
				await Promise.all([closing, closingAgain]);

				expect([openWhileWaiting, client.socketOpen]).toEqual([true, false]);
			});
		});

		describe("when it overtakes a connect whose check the server has yet to answer", () => {
			it("rejects the connect", async () => {
				await link.end();
				client.fallSilentOnceOpen();
				const rejection = rejectionOf(link.connect(unaborted));
				await nextTurn();

				await link.close();

				expect(await rejection).toBeInstanceOf(BrokerClosedError);
			});
		});
	});

	describe("a connect after an end or a close", () => {
		it("opens the connection again", async () => {
			await link.connect(unaborted);
			await link.end();

			await link.connect(unaborted);

			expect([client.isReady, client.dials]).toEqual([true, 2]);
		});

		it("reports a failed dial as one, never as a loss", async () => {
			await link.connect(unaborted);
			await link.end();
			client.refuseDials(refused);
			const connected = link.connect(unaborted);
			await nextTurn();

			await passOn(clock, FIRST_DELAY_MS);
			await connected;

			expect(observer.events).toEqual([
				["ready"],
				["dialFailed", refused],
				["ready"],
			]);
		});

		it("opens the connection again once a close still waiting for the server is done", async () => {
			await link.connect(unaborted);
			client.fallSilent();
			const closing = link.close();
			await nextTurn();
			const connected = link.connect(unaborted);

			client.answerAgain();
			await Promise.all([closing, connected]);

			expect({
				isReady: client.isReady,
				dials: client.dials,
				events: observer.events,
			}).toEqual({
				isReady: true,
				dials: 2,
				events: [["ready"], ["ready"]],
			});
		});

		it("dials once, though the connection still closing breaks", async () => {
			await link.connect(unaborted);
			client.fallSilent();
			const closing = link.close();
			await nextTurn();
			const connected = link.connect(unaborted);

			client.drop(reset);
			await Promise.all([closing, connected]);
			await nextTurn();

			expect({
				isReady: client.isReady,
				dials: client.dials,
				events: observer.events,
			}).toEqual({
				isReady: true,
				dials: 2,
				events: [["ready"], ["ready"]],
			});
		});

		it("dials only once the dial it was ended in has closed", async () => {
			const dial = client.holdDial();
			void rejectionOf(link.connect(unaborted));
			await nextTurn();
			void link.end();
			const connected = link.connect(unaborted);
			await nextTurn();
			const dialsWhileHeld = client.dials;

			dial.resolve();
			await connected;

			expect({
				dialsWhileHeld,
				dials: client.dials,
				isReady: client.isReady,
			}).toEqual({ dialsWhileHeld: 1, dials: 2, isReady: true });
		});

		describe("when the end cut a close short", () => {
			it("stays open", async () => {
				await link.connect(unaborted);
				client.fallSilent();
				const closing = link.close();
				await nextTurn();
				void link.end();

				await link.connect(unaborted);
				await closing;

				expect(client.isReady).toBe(true);
			});
		});
	});
});
