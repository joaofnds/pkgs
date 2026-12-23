import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	CloseIncompleteError,
	DeadlineExceededError,
	DeliveryMode,
	Flume,
	Retention,
	StopFailedError,
	TopologyWriteRefusedError,
	WorkerStopFailedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { chargingAndRefunding } from "../test-support/charging-and-refunding";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { nextTurn, settlesWithinATurn } from "../test-support/event-loop-turn";
import { rejectionOf } from "../test-support/rejection-of";
import { retireSubscription } from "../test-support/retire-subscription";
import { stopWhileHandling } from "../test-support/stop-while-handling";
import { StoppingProbe } from "../test-support/stopping-probe";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";

describe(Flume, () => {
	const lowestJitter = 0;
	const permissionRefused = new Error(
		"NOPERM this user has no permissions to run XGROUP",
	);
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let probe: FakeProbe;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		deployment = new Deployment(server);
		clock = new FakeClock();
		probe = new FakeProbe();
		flume = deployment.instance({
			clock,
			random: new FakeRandom(lowestJitter),
			probe,
		});
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("stop", () => {
		it("closes the broker", async () => {
			await flume.start();

			await flume.stop();

			expect(broker.connected).toBe(false);
		});

		it("stops its consumers before it closes the broker", async () => {
			flume.on(
				{ topic: "orders", subscription: "charge" },
				new RecordingHandler(),
			);
			await flume.start();

			await flume.stop();

			expect(broker.connected).toBe(false);
		});

		it("leaves no timer behind once it stops", async () => {
			await flume.start();

			await flume.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("leaves no timer behind when its probe stops it as its start ends a subscription", async () => {
			const earlier = chargingAndRefunding(server, clock);
			await earlier.declare();
			retireSubscription(server, "charge");
			const stoppingProbe = new StoppingProbe();
			const stoppedByProbe = new Flume({
				namespace: "billing",
				broker: server.connect,
				clock,
				probe: stoppingProbe,
			});
			stoppedByProbe.topic("orders");
			stoppedByProbe.on(
				{ topic: "orders", subscription: "charge" },
				new RecordingHandler(),
			);
			stoppingProbe.stopWhenEnded(stoppedByProbe);

			await stoppedByProbe.start();
			await stoppingProbe.stopped;

			expect(clock.pendingTimers).toBe(0);
		});

		describe("when a settle of a waiting subscription is in flight", () => {
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				await flume.start();
				broker.holdTopologyCalls();
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
				stopping = rejectionOf(flume.stop());
			});

			afterEach(async () => {
				clock.advance(30_000);
				await stopping;
			});

			it("waits for the settle", async () => {
				clock.advance(29_999);

				expect(await settlesWithinATurn(stopping)).toBe(false);
			});

			it("rejects at its deadline, leaving the settle", async () => {
				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(DeadlineExceededError, {
						operation: "stop",
						deadlineMs: 30_000,
					}),
				);
			});
		});

		it("stops delivering to its running subscriptions at once while a settle is in flight", async () => {
			const notified = new RecordingHandler();
			flume.topic("payments");
			flume.on({ topic: "payments", subscription: "notify" }, notified);
			flume.on(
				{ topic: "orders", subscription: "charge" },
				new RecordingHandler(),
			);
			await flume.start();
			broker.holdTopologyCalls();
			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

			const stopping = rejectionOf(flume.stop());
			await nextTurn();
			await flume.emit("payments", "one");
			await broker.idle();
			clock.advance(30_000);
			await stopping;

			expect(notified.events).toEqual([]);
		});

		describe("when a settle of a subscription waiting for its position is in flight", () => {
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				server.failPositionCreatesWith(new TopologyWriteRefusedError("memory"));
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "refresh-cache" },
					new RecordingHandler(),
					{
						delivery: DeliveryMode.Broadcast,
					},
				);
				await flume.start();
				broker.holdTopologyCalls();
				await elapse(clock, 0);
				stopping = rejectionOf(flume.stop());
			});

			afterEach(async () => {
				clock.advance(30_000);
				await stopping;
			});

			it("waits for the settle", async () => {
				clock.advance(29_999);

				expect(await settlesWithinATurn(stopping)).toBe(false);
			});

			it("rejects at its deadline, leaving the settle", async () => {
				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(DeadlineExceededError, {
						operation: "stop",
						deadlineMs: 30_000,
					}),
				);
			});
		});

		it("reports no failure of a topology re-read its close ended", async () => {
			flume.topic("orders");
			await flume.start();
			broker.holdTopologyCalls();
			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
			const stopping = rejectionOf(flume.stop());

			clock.advance(30_000);
			await stopping;
			await nextTurn();

			expect(probe.topologyRereadFailures).toEqual([]);
		});

		describe("while a handler runs", () => {
			it.each([
				{ stopDeadlineMs: 5_000, cutoffMs: 4_000 },
				{ stopDeadlineMs: 1_000, cutoffMs: 500 },
			])(
				"cuts the handler off at $cutoffMs ms of a $stopDeadlineMs ms stop deadline, keeping the rest to release its delivery",
				async ({ stopDeadlineMs, cutoffMs }) => {
					const { signal, stopping } = await stopWhileHandling(
						server,
						clock,
						stopDeadlineMs,
					);

					await elapse(clock, cutoffMs - 1);
					const before = signal.aborted;
					await elapse(clock, 1);
					const at = signal.aborted;
					await stopping;

					expect({ before, at }).toEqual({ before: false, at: true });
				},
			);

			it("cuts the handler off with the stop deadline as its reason", async () => {
				const { signal, stopping } = await stopWhileHandling(
					server,
					clock,
					5_000,
				);

				clock.advance(4_000);
				await stopping;

				expect(signal.reason).toEqual(
					anError(DeadlineExceededError, {
						operation: "stop",
						deadlineMs: 5_000,
					}),
				);
			});
		});

		describe("when the broker's close outlasts the stop deadline", () => {
			beforeEach(() => broker.holdCloses());

			it("rejects at its default deadline of 30 s, naming what the close left", async () => {
				await flume.start();
				const stopping = rejectionOf(flume.stop());
				await broker.untilCloseHeld();

				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(CloseIncompleteError, { outstanding: ["fake connection"] }),
				);
			});

			it("ends the close with the stop deadline as its cause", async () => {
				await flume.start();
				const stopping = rejectionOf(flume.stop());
				await broker.untilCloseHeld();

				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(CloseIncompleteError, {
						cause: anError(DeadlineExceededError, {
							operation: "stop",
							deadlineMs: 30_000,
						}),
					}),
				);
			});

			describe("before its deadline", () => {
				let stopping: Promise<unknown>;

				beforeEach(async () => {
					await flume.start();
					stopping = rejectionOf(flume.stop());
					await broker.untilCloseHeld();
				});

				afterEach(async () => {
					clock.advance(30_000);
					await stopping;
				});

				it("keeps its deadline pending until 30 s have passed", async () => {
					clock.advance(29_999);

					expect(await settlesWithinATurn(stopping)).toBe(false);
				});
			});

			it("rejects at the stop deadline it was built with", async () => {
				const bounded = new Flume({
					namespace: "billing",
					broker: server.connect,
					clock,
					probe: new FakeProbe(),
					stopDeadlineMs: 5_000,
				});
				server.broker(bounded.instanceId).holdCloses();
				await bounded.start();
				const stopping = rejectionOf(bounded.stop());
				await server.broker(bounded.instanceId).untilCloseHeld();

				clock.advance(5_000);

				expect(await stopping).toEqual(
					anError(CloseIncompleteError, {
						cause: anError(DeadlineExceededError, { deadlineMs: 5_000 }),
					}),
				);
			});
		});

		describe("when a consumer's stop outlasts the stop deadline", () => {
			let heldBroker: FakeBroker;
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				const held = new Flume({
					namespace: "billing",
					broker: server.connect,
					clock,
					probe: new FakeProbe(),
				});

				heldBroker = server.broker(held.instanceId);
				held.topic("orders");
				held.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				await held.start();
				heldBroker.holdConsumerStops();
				stopping = rejectionOf(held.stop());
				await nextTurn();
			});

			afterEach(async () => {
				clock.advance(30_000);
				await stopping;
			});

			it("rejects at the stop deadline", async () => {
				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(DeadlineExceededError, {
						operation: "stop",
						deadlineMs: 30_000,
					}),
				);
			});

			it("closes the broker", async () => {
				clock.advance(30_000);

				await stopping;

				expect(heldBroker.connected).toBe(false);
			});
		});

		describe("when a failed start is still rolling back at the stop deadline", () => {
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				const failed = chargingAndRefunding(server, clock);
				const failedBroker = server.broker(failed.instanceId);

				failedBroker.failPrepares(
					(sub) => sub.name === "refund",
					permissionRefused,
				);
				failedBroker.holdConsumerStops();
				void rejectionOf(failed.start());
				await nextTurn();
				stopping = rejectionOf(failed.stop());
				await nextTurn();
			});

			afterEach(async () => {
				clock.advance(30_000);
				await stopping;
			});

			it("rejects at the stop deadline", async () => {
				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(DeadlineExceededError, {
						operation: "stop",
						deadlineMs: 30_000,
					}),
				);
			});
		});

		describe("when a consumer fails to stop", () => {
			it("rejects naming the stop failure", async () => {
				const failing = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				const failingBroker = server.broker(failing.instanceId);
				failing.topic("orders");
				failing.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				await failing.start();
				failingBroker.failConsumerStopsWith(new Error("consumer stop failed"));

				const rejection = await rejectionOf(failing.stop());

				expect(rejection).toEqual(anError(WorkerStopFailedError));
			});

			it("still closes the broker", async () => {
				const failing = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				const failingBroker = server.broker(failing.instanceId);
				failing.topic("orders");
				failing.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				await failing.start();
				failingBroker.failConsumerStopsWith(new Error("consumer stop failed"));

				await rejectionOf(failing.stop());

				expect(failingBroker.connected).toBe(false);
			});

			it("rejects with both failures when the broker's close fails too", async () => {
				const failing = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				const failingBroker = server.broker(failing.instanceId);
				failing.topic("orders");
				failing.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				await failing.start();
				const closing = new Error("close failed");
				failingBroker.failConsumerStopsWith(new Error("consumer stop failed"));
				failingBroker.failClosesWith(closing);

				const rejection = await rejectionOf(failing.stop());

				expect(rejection).toEqual(
					anError(StopFailedError, {
						errors: [anError(WorkerStopFailedError), closing],
					}),
				);
			});

			it("rejects with both failures when a sweep is still in progress at its deadline", async () => {
				const failingServer = new FakeServer();
				const failing = new Flume({
					namespace: "billing",
					broker: failingServer.connect,
					clock,
					random: new FakeRandom(lowestJitter),
					probe: new FakeProbe(),
				});
				const failingBroker = failingServer.broker(failing.instanceId);
				failing.topic("orders", {
					retention: Retention.window({ maxAgeMs: 60_000 }),
				});
				failing.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				await failing.start();
				failingBroker.holdSweeps();
				await elapse(clock, 4_800);
				failingBroker.failConsumerStopsWith(new Error("consumer stop failed"));
				const stopping = rejectionOf(failing.stop());
				await nextTurn();

				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(StopFailedError, {
						errors: [
							anError(WorkerStopFailedError),
							anError(DeadlineExceededError, {
								operation: "stop",
								deadlineMs: 30_000,
							}),
						],
					}),
				);
			});
		});
	});
});
