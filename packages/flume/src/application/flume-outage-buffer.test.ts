import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	Flume,
	PublishRefusedError,
	PublishRejectedError,
	PublishUnknownError,
	TopologyReadRefusedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { confirmedRounds } from "../test-support/confirmed-rounds";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { EmittingHandler } from "../test-support/emitting-handler";
import { heldEventIds } from "../test-support/held-event-ids";
import { nextTurn } from "../test-support/next-turn";
import { outcomeOf } from "../test-support/outcome-of";
import { publishedEnvelope } from "../test-support/published-envelope";
import { rejectionOf } from "../test-support/rejection-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";

describe(Flume, () => {
	const outageBufferMs = 60_000;
	let server: FakeServer;
	let clock: FakeClock;
	let probe: FakeProbe;
	let deployment: Deployment;
	let flume: Flume;
	let broker: FakeBroker;

	beforeEach(async () => {
		server = new FakeServer();
		clock = new FakeClock();
		probe = new FakeProbe();
		deployment = new Deployment(server, clock);
		flume = await deployment.started(
			(instance) => {
				instance.topic("orders");
				instance.topic("payments");
			},
			{ probe, outageBufferMs },
		);
		broker = server.broker(flume.instanceId);
	});

	afterEach(async () => {
		const stopping = deployment.stop();

		await elapse(clock, 29_000);
		await stopping;
	});

	describe("an emit made during an outage", () => {
		it("resolves once the connection is back and the event is stored", async () => {
			const reconnect = broker.dropConnection();
			const emitted = flume.emit("orders", "one", { id: "order-1" });
			await elapse(clock, 5_000);

			reconnect();
			await elapse(clock, 1_000);

			expect(await emitted).toBe("order-1");
			expect(broker.publishedTo("orders")).toMatchObject([
				{ id: "order-1", payload: "one" },
			]);
		});

		it("is reported as published and never as failed", async () => {
			const reconnect = broker.dropConnection();
			const emitted = flume.emit("orders", "one");
			await elapse(clock, 5_000);

			reconnect();
			await elapse(clock, 1_000);
			await emitted;

			expect({
				published: probe.publishedCalls,
				failed: probe.publishFailedCalls,
			}).toEqual({ published: [{ name: "orders" }], failed: [] });
		});

		it("is stored once with the time it was emitted at", async () => {
			const reconnect = broker.dropConnection();
			const emittedAt = clock.now();
			const emitted = flume.emit("orders", "one");
			await elapse(clock, 5_000);

			reconnect();
			await elapse(clock, 1_000);
			await emitted;

			expect(publishedEnvelope(broker).dispatchedAt).toEqual(emittedAt);
		});

		it("is stored when its topic's record could not be read until then", async () => {
			await deployment.startedOwnerOf("refunds");
			const recovered = broker.failTopologyCallsWith(
				new TopologyReadRefusedError("unavailable", new Error("LOADING")),
			);
			const emitted = flume.emit("refunds", "one", { id: "refund-1" });
			await elapse(clock, 5_000);

			recovered();
			await elapse(clock, 1_000);

			expect(await emitted).toBe("refund-1");
		});

		it.each(["disconnected", "unavailable", "window-full"] as const)(
			"waits while the broker refuses it as %s",
			async (reason) => {
				const accept = broker.refusePublishes(reason);
				const emitted = flume.emit("orders", "one", { id: "order-1" });
				await elapse(clock, 5_000);

				accept();
				await elapse(clock, 1_000);

				expect(await emitted).toBe("order-1");
			},
		);

		describe("when the server never answers its first attempt", () => {
			it("is sent again with the same id", async () => {
				const release = broker.holdPublishes();
				const emitted = flume.emit("orders", "one", { id: "order-1" });
				await broker.publishesHeld(1);
				await elapse(clock, 5_000);

				release();
				await elapse(clock, 1_000);
				await emitted;

				expect(
					broker.publishedTo("orders").map((message) => message.id),
				).toEqual(["order-1", "order-1"]);
			});
		});
	});

	describe("an emit that outlasts the outage buffer", () => {
		it("rejects as its last attempt did once it was held for that long", async () => {
			broker.dropConnection();
			const emitted = outcomeOf(flume.emit("orders", "one"));
			await nextTurn();

			await elapse(clock, outageBufferMs - 1);
			const early = await settlesWithinATurn(emitted);
			await elapse(clock, 1);

			expect({ early, outcome: await emitted }).toEqual({
				early: false,
				outcome: anError(PublishRefusedError, { reason: "disconnected" }),
			});
		});

		it("is reported as one failed publish", async () => {
			broker.dropConnection();
			const emitted = rejectionOf(flume.emit("orders", "one"));
			await nextTurn();

			await elapse(clock, outageBufferMs);
			await emitted;

			expect(probe.publishFailedCalls).toMatchObject([
				{ topic: { name: "orders" }, failure: { reason: "disconnected" } },
			]);
		});

		it("is not sent once the connection is back", async () => {
			const reconnect = broker.dropConnection();
			const emitted = rejectionOf(flume.emit("orders", "one"));
			await nextTurn();
			await elapse(clock, outageBufferMs - 500);
			await elapse(clock, 500);
			await emitted;

			reconnect();
			await elapse(clock, 1_000);

			expect(broker.published).toHaveLength(0);
		});

		it("ends an attempt still unanswered then, with an unknown outcome", async () => {
			const accept = broker.refusePublishes("unavailable");
			const emitted = outcomeOf(flume.emit("orders", "one"));
			await nextTurn();
			await elapse(clock, outageBufferMs - 2_000);
			broker.holdPublishes();
			accept();
			await elapse(clock, 1_000);
			await broker.publishesHeld(1);

			await elapse(clock, 1_000);

			expect(await emitted).toEqual(
				anError(PublishUnknownError, { reason: "deadline" }),
			);
		});

		describe("when an earlier attempt may have stored it", () => {
			it("rejects as its last attempt did when that one may have too", async () => {
				broker.holdPublishes();
				const emitted = rejectionOf(flume.emit("orders", "one"));
				await broker.publishesHeld(1);
				await elapse(clock, 5_000);
				await elapse(clock, 1_000);
				await broker.publishesHeld(2);
				await elapse(clock, 5_000);

				await elapse(clock, outageBufferMs - 6_000);

				expect(await emitted).toEqual(
					anError(PublishUnknownError, { reason: "deadline" }),
				);
			});

			it("rejects as unknown, with its last failure as the cause", async () => {
				broker.holdPublishes();
				const emitted = rejectionOf(flume.emit("orders", "one"));
				await broker.publishesHeld(1);
				await elapse(clock, 5_000);
				broker.dropConnection();
				await elapse(clock, 1_000);

				await elapse(clock, outageBufferMs - 1_000);

				expect(await emitted).toEqual(
					anError(PublishUnknownError, {
						reason: "unclassified",
						cause: anError(PublishRefusedError, { reason: "disconnected" }),
					}),
				);
			});
		});
	});

	describe("an emit that fails for a cause no outage explains", () => {
		it.each(["full", "memory", "eviction-policy"] as const)(
			"is refused at once as %s",
			async (reason) => {
				broker.refusePublishes(reason);

				const refusal = await rejectionOf(flume.emit("orders", "one"));

				expect(refusal).toEqual(anError(PublishRefusedError, { reason }));
			},
		);

		it.each([
			"frame-too-large",
			"not-declared",
			"lost",
			"retired",
			"permission",
			"unsupported-record-version",
			"invalid-record",
		] as const)("is rejected at once as %s", async (reason) => {
			broker.rejectPublishes(reason);

			const rejection = await rejectionOf(flume.emit("orders", "one"));

			expect(rejection).toEqual(anError(PublishRejectedError, { reason }));
		});

		it("rejects with it when a held emit meets it later", async () => {
			const reconnect = broker.dropConnection();
			const emitted = rejectionOf(flume.emit("orders", "one"));
			await nextTurn();
			broker.rejectPublishes("permission");

			reconnect();
			await elapse(clock, 1_000);

			expect(await emitted).toEqual(
				anError(PublishRejectedError, { reason: "permission" }),
			);
		});
	});

	describe("emits held together", () => {
		it("fill the buffer once their frames are 16 MiB", async () => {
			broker.dropConnection();
			const settling = Array.from({ length: 280 }, () =>
				settlesWithinATurn(flume.emit("orders", "x".repeat(60_000))),
			);

			const settled = await Promise.all(settling);

			expect({ last: settled[278], next: settled[279] }).toEqual({
				last: false,
				next: true,
			});
		});

		it("are sent one at first, then twice as many each round up to 256", async () => {
			const reconnect = broker.dropConnection();
			const emitted = Array.from({ length: 1_000 }, () =>
				flume.emit("orders", "one"),
			);
			await nextTurn();
			broker.holdPublishes();
			reconnect();
			await elapse(clock, 1_000);

			const rounds = await confirmedRounds(broker, { rounds: 11, answered: 0 });
			await Promise.all(emitted);

			expect(rounds).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 256, 233]);
		});

		it("start again from one after a pause once one of them fails", async () => {
			const reconnect = broker.dropConnection();
			const emitted = Array.from({ length: 6 }, () =>
				flume.emit("orders", "one"),
			);
			await nextTurn();
			broker.holdPublishes();
			reconnect();
			await elapse(clock, 1_000);
			await confirmedRounds(broker, { rounds: 1, answered: 0 });
			broker.heldPublishes[1].fail(new Error("ERR"));
			broker.heldPublishes[2].confirm();
			await nextTurn();
			const sentBeforeThePause = broker.heldPublishes.length;

			await elapse(clock, 1_000);
			const rounds = await confirmedRounds(broker, { rounds: 3, answered: 3 });
			await Promise.all(emitted);

			expect({ sentBeforeThePause, rounds }).toEqual({
				sentBeforeThePause: 3,
				rounds: [1, 2, 1],
			});
		});

		it("let the next one through while the server keeps silent on the first", async () => {
			const reconnect = broker.dropConnection();
			void outcomeOf(flume.emit("orders", "one", { id: "order-1" }));
			void outcomeOf(flume.emit("orders", "one", { id: "order-2" }));
			await nextTurn();
			broker.holdPublishes();
			reconnect();
			await elapse(clock, 1_000);

			await elapse(clock, 5_000);
			await elapse(clock, 1_000);

			expect(heldEventIds(broker)).toEqual(["order-1", "order-2"]);
		});

		it("do not wait for a topic the server keeps silent on", async () => {
			const reconnect = broker.dropConnection();
			void outcomeOf(flume.emit("payments", "one", { id: "payment-1" }));
			void outcomeOf(flume.emit("orders", "one", { id: "order-1" }));
			await nextTurn();
			broker.holdPublishes();
			reconnect();

			await elapse(clock, 1_000);

			expect(heldEventIds(broker)).toEqual(["payment-1", "order-1"]);
		});

		it("each expire on time while the server keeps silent on another", async () => {
			const accept = broker.refusePublishes("unavailable");
			const first = flume.emit("orders", "one", { id: "order-1" });
			const expiring = outcomeOf(
				flume.emit("orders", "one", { id: "order-2" }),
			);
			await nextTurn();
			await elapse(clock, 2_000);
			void outcomeOf(flume.emit("orders", "one", { id: "order-3" }));
			await elapse(clock, 55_000);
			broker.holdPublishes();
			accept();
			await elapse(clock, 1_000);
			await confirmedRounds(broker, { rounds: 1, answered: 0 });
			await first;
			const sentTogether = heldEventIds(broker).slice(1);
			broker.heldPublishes[2].fail(new Error("ERR"));

			await elapse(clock, 2_000);

			expect({
				sentTogether,
				expired: await settlesWithinATurn(expiring),
			}).toEqual({ sentTogether: ["order-3", "order-2"], expired: true });
		});
	});

	describe("stop", () => {
		it("waits until each held emit is stored", async () => {
			const accept = broker.refusePublishes("unavailable");
			const emitted = flume.emit("orders", "one", { id: "order-1" });
			await nextTurn();
			const stopping = flume.stop();
			const early = await settlesWithinATurn(stopping);

			accept();
			await elapse(clock, 1_000);
			await stopping;

			expect({ early, stored: await emitted }).toEqual({
				early: false,
				stored: "order-1",
			});
		});

		it("waits for an emit the server has yet to answer, and holds it once it fails", async () => {
			const release = broker.holdPublishes();
			const emitted = outcomeOf(flume.emit("orders", "one", { id: "order-1" }));
			await broker.publishesHeld(1);
			const stopping = flume.stop();
			await nextTurn();
			await elapse(clock, 5_000);

			release();
			await elapse(clock, 1_000);
			await stopping;

			expect(await emitted).toBe("order-1");
		});

		it("holds what a handler emits before that handler has ended", async () => {
			const handler = new EmittingHandler(() =>
				consuming.emit("payments", "one", { id: "payment-1" }),
			);
			const consuming = await deployment.started(
				(instance) => {
					instance.topic("payments");
					instance.on({ topic: "orders", subscription: "charge" }, handler);
				},
				{ outageBufferMs },
			);
			await flume.emit("orders", "one");
			await handler.entered;
			const accept = server
				.broker(consuming.instanceId)
				.refusePublishes("unavailable");
			const stopping = consuming.stop();
			await nextTurn();

			handler.release();
			await nextTurn();
			accept();
			await elapse(clock, 1_000);
			await stopping;

			expect(broker.publishedTo("payments")).toMatchObject([
				{ id: "payment-1" },
			]);
		});

		it("rejects what it still holds as its last attempt did, a second before its deadline", async () => {
			broker.dropConnection();
			const emitted = outcomeOf(flume.emit("orders", "one"));
			await nextTurn();
			const stopping = flume.stop();
			await nextTurn();

			await elapse(clock, 28_999);
			const early = await settlesWithinATurn(emitted);
			await elapse(clock, 1);
			await stopping;

			expect({ early, outcome: await emitted }).toEqual({
				early: false,
				outcome: anError(PublishRefusedError, { reason: "disconnected" }),
			});
		});

		it("holds no emit that fails after that second began", async () => {
			broker.refusePublishes("unavailable");
			const closed = broker.holdCloses();
			void outcomeOf(flume.emit("orders", "one"));
			await nextTurn();
			const stopping = flume.stop();
			await elapse(clock, 29_000);

			const late = await rejectionOf(flume.emit("orders", "one"));
			closed();
			await stopping;

			expect(late).toEqual(
				anError(PublishRefusedError, { reason: "disconnected" }),
			);
		});

		it("leaves no timer behind once it gave up on what it held", async () => {
			broker.dropConnection();
			const emitted = outcomeOf(flume.emit("orders", "one"));
			await nextTurn();
			const stopping = flume.stop();
			await nextTurn();

			await elapse(clock, 29_000);
			await stopping;
			await emitted;

			expect(clock.pendingTimers).toBe(0);
		});

		describe("when start has not ended", () => {
			it("rejects at once what it held while starting", async () => {
				const starting = deployment.instance({ outageBufferMs });
				server
					.broker(starting.instanceId)
					.failDialsWith(new Error("ECONNREFUSED"));
				void outcomeOf(starting.start());
				const emitted = outcomeOf(starting.emit("orders", "one"));
				await nextTurn();

				void starting.stop();

				expect(await settlesWithinATurn(emitted)).toBe(true);
			});
		});
	});

	describe("when start fails before its deadline", () => {
		it("rejects at once what it held while starting", async () => {
			const starting = deployment.instance({ outageBufferMs });
			const refused = server.broker(starting.instanceId);
			const answer = refused.holdTopologyCalls();
			starting.topic("refunds");
			void outcomeOf(starting.start());
			refused.refusePublishes("unavailable");
			const emitted = outcomeOf(starting.emit("refunds", "one"));
			await nextTurn();

			refused.failTopologyCallsWith(new Error("declaration refused"));
			answer();

			expect(await settlesWithinATurn(emitted)).toBe(true);
		});
	});

	describe("when start fails at its deadline", () => {
		it("rejects at once what it held while starting", async () => {
			const starting = deployment.instance({ outageBufferMs });
			server
				.broker(starting.instanceId)
				.failDialsWith(new Error("ECONNREFUSED"));
			const started = outcomeOf(starting.start({ deadlineMs: 10_000 }));
			const emitted = outcomeOf(starting.emit("orders", "one"));
			await nextTurn();

			await elapse(clock, 10_000);
			await started;

			expect(await settlesWithinATurn(emitted)).toBe(true);
		});
	});
});
