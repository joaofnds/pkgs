import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode, Flume, Topic, TopologyLostError } from "../index";
import { MAX_RECONNECT_DELAY_MS } from "../mechanism/reconnect-delay";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { nextTurn } from "../test-support/event-loop-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { retireSubscription } from "../test-support/retire-subscription";
import { retireTopic } from "../test-support/retire-topic";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	const lowestJitter = 0;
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

	describe("while running", () => {
		it("shows the memory use the broker last read in its status", async () => {
			broker.reportMemory({ usedBytes: 250, maxBytes: 1_000 });

			await flume.start();

			expect(flume.status().memory).toEqual({
				usedBytes: 250,
				maxBytes: 1_000,
			});
		});

		it("shows the memory use as a value the host cannot change", async () => {
			broker.reportMemory({ usedBytes: 250, maxBytes: 1_000 });

			await flume.start();

			expect(Object.isFrozen(flume.status().memory)).toBe(true);
		});

		it("reports a read of a subscription that fails, and leaves the subscription running", async () => {
			flume.topic("orders");
			const charge = flume.on(
				{ topic: "orders", subscription: "charge" },
				new RecordingHandler(),
			);
			await flume.start();

			broker.failReads(
				(sub) => sub.name === "charge",
				new Error("LOADING the dataset is loading"),
			);

			expect([probe.readFailedCalls, charge.state]).toEqual([
				[
					{
						sub: {
							topic: "orders",
							namespace: "billing",
							subscription: "charge",
							delivery: DeliveryMode.Competing,
						},
						error: {
							name: "Error",
							message: "LOADING the dataset is loading",
							stack: expect.any(String),
						},
					},
				],
				{ status: "running" },
			]);
		});

		it("reports a read the broker refuses to end while the subscription stops", async () => {
			flume.topic("orders");
			flume.on(
				{ topic: "orders", subscription: "charge" },
				new RecordingHandler(),
			);
			await flume.start();
			broker.refuseReadEndsWith(new Error("NOPERM CLIENT UNBLOCK"));

			await flume.stop();

			expect(probe.readFailedCalls.map((call) => call.error)).toEqual([
				{
					name: "Error",
					message: "NOPERM CLIENT UNBLOCK",
					stack: expect.any(String),
				},
			]);
		});

		it("ends a subscription whose position is deleted as lost while its entry is active", async () => {
			flume.topic("orders");
			const charge = flume.on(
				{ topic: "orders", subscription: "charge" },
				new RecordingHandler(),
			);
			await flume.start();

			server.deletePosition(ordersSubscription("charge"));

			expect(await charge.terminal).toEqual(
				expect.objectContaining({
					reason: "lost",
					cause: expect.any(TopologyLostError),
				}),
			);
		});

		it("ends a subscription whose position a retire deleted as retired", async () => {
			flume.topic("orders");
			const charge = flume.on(
				{ topic: "orders", subscription: "charge" },
				new RecordingHandler(),
			);
			await flume.start();

			retireSubscription(server, "charge");
			server.deletePosition(ordersSubscription("charge"));

			expect(await charge.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});

		describe("when the first re-read after a broadcast position's deletion fails", () => {
			it("re-reads again and ends the retired subscription without creating its position", async () => {
				flume.topic("orders");
				const notify = flume.on(
					{ topic: "orders", subscription: "notify" },
					new RecordingHandler(),
					{
						delivery: DeliveryMode.Broadcast,
					},
				);
				await flume.start();
				retireSubscription(server, "notify");
				broker.failEntryReadsWith(new Error("connection reset"), {
					topic: "orders",
					subscription: "notify",
				});

				server.deletePosition(ordersSubscription("notify"));
				await nextTurn();
				broker.restoreEntryReads();
				await elapse(clock, MAX_RECONNECT_DELAY_MS);

				expect({
					state: notify.state,
					positions: server.instancePositions(new Topic("orders"), 0),
				}).toEqual({
					state: expect.objectContaining({
						status: "terminal",
						reason: "retired",
					}),
					positions: [],
				});
			});
		});

		it("ends the subscriptions of a topic whose stream a retire deleted as retired", async () => {
			flume.topic("orders");
			const charge = flume.on(
				{ topic: "orders", subscription: "charge" },
				new RecordingHandler(),
			);
			await flume.start();

			retireTopic(server, "orders");
			server.deleteTopic(new Topic("orders"));

			expect(await charge.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});
	});

	describe("status", () => {
		it("reports the broker disconnected before start", () => {
			expect(flume.status().connected).toBe(false);
		});

		it("reports the broker connected once started", async () => {
			await flume.start();

			expect(flume.status().connected).toBe(true);
		});

		it("reports the broker disconnected while its connection is down", async () => {
			await flume.start();

			broker.dropConnection();

			expect(flume.status().connected).toBe(false);
		});

		it("reports the broker connected again once its connection returns", async () => {
			await flume.start();
			broker.dropConnection();

			broker.restoreConnection();

			expect(flume.status().connected).toBe(true);
		});
	});
});
