import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	DeliveryMode,
	Flume,
	type SubscriptionState,
	TopologyWriteRefusedError,
} from "../index";
import { MAX_RECONNECT_DELAY_MS } from "../mechanism/reconnect-delay";
import { advanceInSteps } from "../test-support/clock-steps";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { observedFailure } from "../test-support/observed-failure";
import { rejectionOf } from "../test-support/rejection-of";
import { startOverMemory } from "../test-support/start-over-memory";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";

describe(Flume, () => {
	const memory = new TopologyWriteRefusedError("memory");
	const waitingForPosition: SubscriptionState = {
		status: "waiting",
		reason: "position-refused",
		cause: memory,
	};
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
		flume = deployment.instance({ probe });
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("start", () => {
		describe("when creating a subscription's position fails", () => {
			it("rejects with the broker's error", async () => {
				const refused = new Error("position refused");
				await deployment.startedOwnerOf("orders");
				server.state.failPositionCreatesWith(refused);
				subscribeToOrders(flume, "charge");

				const rejection = await rejectionOf(flume.start());

				expect(rejection).toBe(refused);
			});

			it("closes the broker", async () => {
				const refused = new Error("position refused");
				await deployment.startedOwnerOf("orders");
				server.state.failPositionCreatesWith(refused);
				subscribeToOrders(flume, "charge");

				await rejectionOf(flume.start());

				expect(broker.connected).toBe(false);
			});
		});

		describe("when the server refuses a broadcast position for memory", () => {
			it("resolves with the broadcast subscription waiting for its position", async () => {
				const started = await startOverMemory({
					server,
					deployment,
					flume,
				});

				expect(started.refresh.state).toEqual(waitingForPosition);
			});

			it("reports that the subscription waits for its position, with the server's error", async () => {
				await startOverMemory({ server, deployment, flume });

				expect(probe.subscriptionWaitingCalls).toEqual([
					{
						topic: "orders",
						namespace: "billing",
						subscription: "refresh-cache",
						delivery: DeliveryMode.Broadcast,
						reason: "position-refused",
						cause: observedFailure(memory),
					},
				]);
			});

			it("runs the other subscriptions", async () => {
				const started = await startOverMemory({
					server,
					deployment,
					flume,
				});

				expect(started.charge.state).toEqual({ status: "running" });
			});

			it("creates the position and runs the subscription at the first retry after memory falls", async () => {
				const { refresh, memoryFalls } = await startOverMemory({
					server,
					deployment,
					flume,
				});
				await elapse(clock, 0);

				memoryFalls();
				await elapse(clock, 0);

				expect(refresh.state).toEqual({ status: "running" });
			});

			describe("when chance draws the middle of the delay", () => {
				let full: FakeServer;
				let jittered: Deployment;

				beforeEach(() => {
					full = new FakeServer();
					jittered = new Deployment(full, clock, 0.5);
				});

				afterEach(() => jittered.stop());

				it("retries at half the first reconnect delay", async () => {
					const { refresh, memoryFalls } = await startOverMemory({
						server: full,
						deployment: jittered,
						flume: jittered.instance(),
					});
					memoryFalls();

					await elapse(clock, 124);
					const early = refresh.state;
					await elapse(clock, 1);

					expect([early, refresh.state]).toEqual([
						waitingForPosition,
						{ status: "running" },
					]);
				});
			});

			it("waits for the topic again when the server loses its data, and runs once the topic is declared", async () => {
				const { refresh, memoryFalls } = await startOverMemory({
					server,
					deployment,
					flume,
				});
				server.reset();
				memoryFalls();
				await elapse(clock, 0);
				const withoutTopic = refresh.state;

				await deployment.startedOwnerOf("orders");
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect({ withoutTopic, declared: refresh.state }).toEqual({
					withoutTopic: { status: "waiting", reason: "topic-not-declared" },
					declared: { status: "running" },
				});
			});

			it("keeps the subscription waiting while the server refuses", async () => {
				const started = await startOverMemory({
					server,
					deployment,
					flume,
				});

				await advanceInSteps(clock, { steps: 3, stepMs: 10_000 });

				expect(started.refresh.state).toEqual(waitingForPosition);
			});

			it("retries at the reconnect delay a position refused once its waiting topic is declared", async () => {
				const memoryFalls = server.state.failPositionCreatesWith(memory);
				const refresh = subscribeToOrders(flume, "refresh-cache", {
					delivery: DeliveryMode.Broadcast,
				});
				await flume.start();
				await deployment.startedOwnerOf("orders");
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				memoryFalls();
				await elapse(clock, MAX_RECONNECT_DELAY_MS);

				expect(refresh.state).toEqual({ status: "running" });
			});

			it("reports each reason in turn when a subscription waits for its topic and then its position", async () => {
				server.state.failPositionCreatesWith(memory);
				subscribeToOrders(flume, "refresh-cache", {
					delivery: DeliveryMode.Broadcast,
				});
				await flume.start();
				await deployment.startedOwnerOf("orders");

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(
					probe.subscriptionWaitingCalls.map(({ reason }) => reason),
				).toEqual(["topic-not-declared", "position-refused"]);
			});

			it("leaves no retry pending once stopped", async () => {
				await startOverMemory({ server, deployment, flume });

				await flume.stop();

				expect(clock.pendingTimers).toBe(0);
			});
		});

		describe("when the server refuses a competing position for memory", () => {
			it("rejects with the refusal", async () => {
				await deployment.startedOwnerOf("orders");
				server.state.failPositionCreatesWith(memory);
				subscribeToOrders(flume, "charge");

				const rejection = await rejectionOf(flume.start());

				expect(rejection).toBe(memory);
			});
		});

		describe("when the server refuses a broadcast position for permission", () => {
			it("rejects with the refusal", async () => {
				const denied = new TopologyWriteRefusedError("permission");
				await deployment.startedOwnerOf("orders");
				server.state.failPositionCreatesWith(denied);
				subscribeToOrders(flume, "refresh-cache", {
					delivery: DeliveryMode.Broadcast,
				});

				const rejection = await rejectionOf(flume.start());

				expect(rejection).toBe(denied);
			});
		});
	});

	describe("declare", () => {
		describe("when the server refuses a broadcast position for memory", () => {
			it("writes the subscription's entry", async () => {
				await deployment.startedOwnerOf("orders");
				server.state.failPositionCreatesWith(memory);
				subscribeToOrders(flume, "refresh-cache", {
					delivery: DeliveryMode.Broadcast,
				});

				await flume.declare();

				expect(
					server.state.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "refresh-cache",
					}),
				).toMatchObject({ state: "active" });
			});
		});
	});
});
