import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	CloseIncompleteError,
	DeadlineExceededError,
	DeliveryMode,
	Flume,
	Retention,
	StopFailedError,
	TopologyWriteRefusedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { chargingAndRefunding } from "../test-support/charging-and-refunding";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { nextTurn } from "../test-support/next-turn";
import { RecoveringBrokers } from "../test-support/recovering-brokers";
import { registerCharge } from "../test-support/register-charge";
import { rejectionOf } from "../test-support/rejection-of";
import { retireSubscription } from "../test-support/retire-subscription";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { stopWhileHandling } from "../test-support/stop-while-handling";
import { StoppingProbe } from "../test-support/stopping-probe";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { ConsumerStopFailedError } from "./consumer-stop-failed-error";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";

describe(Flume, () => {
	const permissionRefused = new Error(
		"NOPERM this user has no permissions to run XGROUP",
	);
	const maxAgeMs = 60_000;
	const firstSweepMs = 4_800;
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let probe: FakeProbe;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		clock = new FakeClock();
		deployment = new Deployment(server, clock);
		probe = new FakeProbe();
		flume = deployment.instance({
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

		it("keeps the broker connected until its consumers have stopped", async () => {
			registerCharge(flume);
			await flume.start();
			const release = broker.holdConsumerStops();

			const stopping = flume.stop();
			await nextTurn();
			const whileStopping = broker.connected;
			release();
			await stopping;

			expect({ whileStopping, onceStopped: broker.connected }).toEqual({
				whileStopping: true,
				onceStopped: false,
			});
		});

		it("leaves no timer behind once it stops", async () => {
			await flume.start();

			await flume.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("stops delivering to its running subscriptions at once while a settle is in flight", async () => {
			const notified = new RecordingHandler();
			flume.topic("payments");
			flume.on({ topic: "payments", subscription: "notify" }, notified);
			subscribeToOrders(flume, "charge");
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

		it("reports no failure of a topology re-read its close ended", async () => {
			flume.topic("orders");
			await flume.start();
			broker.holdTopologyCalls();
			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
			const stopping = rejectionOf(flume.stop());

			clock.advance(30_000);
			await stopping;
			await nextTurn();

			expect(probe.topologyRereadFailedCalls).toEqual([]);
		});

		describe("when a settle of a waiting subscription is in flight", () => {
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				subscribeToOrders(flume, "charge");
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

		describe("when a settle of a subscription waiting for its position is in flight", () => {
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				server.state.failPositionCreatesWith(
					new TopologyWriteRefusedError("memory"),
				);
				flume.topic("orders");
				subscribeToOrders(flume, "refresh-cache", {
					delivery: DeliveryMode.Broadcast,
				});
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

		describe("while a lost position is created again", () => {
			it("closes the broker only once the loss is recorded", async () => {
				const brokers = new RecoveringBrokers(server.state);
				const recovering = deployment.instance({ broker: brokers.connect });
				const [recoveringBroker] = brokers.opened;
				recovering.topic("orders");
				subscribeToOrders(recovering, "refresh-cache", {
					delivery: DeliveryMode.Broadcast,
				});
				await recovering.start();
				const finishCreate = recoveringBroker.topology.holdCreates();
				const finishRecord = recoveringBroker.retention.hold("recordLoss");
				recoveringBroker.lose(() => true);
				await nextTurn();

				const stopping = recovering.stop();
				await nextTurn();
				finishCreate();
				await nextTurn();
				const connectedWhileRecording = recoveringBroker.connected;
				finishRecord();
				await stopping;

				expect({
					connectedWhileRecording,
					connected: recoveringBroker.connected,
				}).toEqual({ connectedWhileRecording: true, connected: false });
			});
		});

		describe("while a handler runs", () => {
			it.each([
				{ stopDeadlineMs: 5_000, cutoffMs: 4_000 },
				{ stopDeadlineMs: 1_000, cutoffMs: 500 },
			])(
				"cuts the handler off at $cutoffMs ms of a $stopDeadlineMs ms stop deadline, keeping the rest to release its delivery",
				async ({ stopDeadlineMs, cutoffMs }) => {
					const { signal, stopping } = await stopWhileHandling(
						deployment,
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
				const { signal, stopping } = await stopWhileHandling(deployment, 5_000);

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

			it("rejects at the stop deadline it was built with", async () => {
				const bounded = deployment.unmanaged({ stopDeadlineMs: 5_000 });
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
		});

		describe("when a consumer's stop outlasts the stop deadline", () => {
			let heldBroker: FakeBroker;
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				const held = deployment.unmanaged();

				heldBroker = server.broker(held.instanceId);
				registerCharge(held);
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
				const failed = chargingAndRefunding(deployment);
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
				const failing = deployment.unmanaged();
				const failingBroker = server.broker(failing.instanceId);
				registerCharge(failing);
				await failing.start();
				failingBroker.failConsumerStopsWith(new Error("consumer stop failed"));

				const rejection = await rejectionOf(failing.stop());

				expect(rejection).toEqual(
					anError(ConsumerStopFailedError, { subscription: "charge" }),
				);
			});

			it("still closes the broker", async () => {
				const failing = deployment.unmanaged();
				const failingBroker = server.broker(failing.instanceId);
				registerCharge(failing);
				await failing.start();
				failingBroker.failConsumerStopsWith(new Error("consumer stop failed"));

				await rejectionOf(failing.stop());

				expect(failingBroker.connected).toBe(false);
			});

			describe("when the broker's close fails too", () => {
				it("rejects with both failures", async () => {
					const failing = deployment.unmanaged();
					const failingBroker = server.broker(failing.instanceId);
					registerCharge(failing);
					await failing.start();
					const closing = new Error("close failed");
					failingBroker.failConsumerStopsWith(
						new Error("consumer stop failed"),
					);
					failingBroker.failClosesWith(closing);

					const rejection = await rejectionOf(failing.stop());

					expect(rejection).toEqual(
						anError(StopFailedError, {
							errors: [anError(ConsumerStopFailedError), closing],
						}),
					);
				});
			});

			describe("when a sweep is still in progress at its deadline", () => {
				it("rejects with both failures", async () => {
					const failing = deployment.unmanaged();
					const failingBroker = server.broker(failing.instanceId);
					failing.topic("orders", {
						retention: Retention.window({ maxAgeMs }),
					});
					subscribeToOrders(failing, "charge");
					await failing.start();
					failingBroker.holdSweeps();
					await elapse(clock, firstSweepMs);
					failingBroker.failConsumerStopsWith(
						new Error("consumer stop failed"),
					);
					const stopping = rejectionOf(failing.stop());
					await nextTurn();

					clock.advance(30_000);

					expect(await stopping).toEqual(
						anError(StopFailedError, {
							errors: [
								anError(ConsumerStopFailedError),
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

		describe("when its probe stops it as its start ends a subscription", () => {
			it("leaves no timer behind", async () => {
				const earlier = chargingAndRefunding(deployment);
				await earlier.declare();
				retireSubscription(server, "charge");
				const stoppingProbe = new StoppingProbe();
				const stoppedByProbe = deployment.unmanaged({ probe: stoppingProbe });
				registerCharge(stoppedByProbe);
				stoppingProbe.stopWhenEnded(stoppedByProbe);

				await stoppedByProbe.start();
				await stoppingProbe.stopped;

				expect(clock.pendingTimers).toBe(0);
			});
		});
	});
});
