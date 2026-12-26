import { beforeEach, describe, expect, it } from "bun:test";

import { DeliveryMode, Topic } from "../index";
import { MAX_RECONNECT_DELAY_MS } from "../mechanism/reconnect-delay";
import { Consumer, RunningConsumer } from "../ports/consumer";
import { RollbackFailedError } from "../ports/rollback-failed-error";
import { TopologyLostError } from "../ports/topology-lost-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { AlteringLaterConsumers } from "../test-support/altering-later-consumers";
import { anError } from "../test-support/an-error";
import { connectedBroker } from "../test-support/connected-broker";
import { elapse } from "../test-support/elapse";
import { endAsLost } from "../test-support/end-as-lost";
import { LosingOnStop } from "../test-support/losing-on-stop";
import { nextTurn } from "../test-support/next-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { preparedHandle } from "../test-support/prepared-handle";
import { RecreatedPositions } from "../test-support/recreated-positions";
import { rejectionOf } from "../test-support/rejection-of";
import { utf8Bytes } from "../test-support/utf8-bytes";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { PositionRecreatingConsumer } from "./position-recreating-consumer";

const orders = new Topic("orders");
const refreshCache = ordersSubscription("refresh-cache", {
	delivery: DeliveryMode.Broadcast,
});
const charge = ordersSubscription("charge");

const INSTANCE_ID = "0000000000000001";

describe(PositionRecreatingConsumer, () => {
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let consumer: Consumer;
	let positions: RecreatedPositions;

	beforeEach(async () => {
		server = new FakeServer();
		server.state.createTopic(orders);
		clock = new FakeClock();
		broker = await connectedBroker(server, { clock, id: INSTANCE_ID });
		consumer = broker;
		positions = new RecreatedPositions(broker.topology, clock);
	});

	it("creates a lost broadcast position again and reads the messages published after it", async () => {
		const handle = await positions.consumeThrough(consumer, refreshCache);
		endAsLost(broker, refreshCache);
		await nextTurn();

		server.state.append(orders, utf8Bytes("after the loss"), 0);
		await nextTurn();

		expect({
			recreated: positions.created.map((sub) => sub.key()),
			state: handle.lifetime.state,
			delivered: positions.delivered,
		}).toEqual({
			recreated: [refreshCache.key()],
			state: { status: "running" },
			delivered: ["after the loss"],
		});
	});

	it("records the lost broadcast position as a loss of unknown size once it is created again", async () => {
		await positions.consumeThrough(consumer, refreshCache);

		endAsLost(broker, refreshCache);
		await nextTurn();

		expect(positions.lost.map((sub) => sub.key())).toEqual([
			refreshCache.key(),
		]);
	});

	it("creates it again each time it is lost, and records each loss", async () => {
		await positions.consumeThrough(consumer, refreshCache);
		endAsLost(broker, refreshCache);
		await nextTurn();

		endAsLost(broker, refreshCache);
		await nextTurn();

		expect({
			recreated: positions.created.length,
			losses: positions.lost.length,
		}).toEqual({ recreated: 2, losses: 2 });
	});

	it("passes on a failed read and a failed sweep", async () => {
		const reading = preparedHandle();
		const handle = await positions.consumeThrough(
			{ prepare: async () => reading },
			refreshCache,
		);
		const failures: unknown[] = [];
		handle.lifetime.observeReadFailures((cause) => failures.push(cause));
		handle.lifetime.observeSweepFailures((cause) => failures.push(cause));

		reading.lifetime.readFailed("read cut off");
		reading.lifetime.sweepFailed("sweep refused");

		expect(failures).toEqual(["read cut off", "sweep refused"]);
	});

	it("leaves a competing consumer's loss to end it", async () => {
		const handle = await positions.consumeThrough(consumer, charge);

		endAsLost(broker, charge);

		expect([await handle.lifetime.ended, positions.created]).toEqual([
			{
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			},
			[],
		]);
	});

	describe("when a handler still runs as the position is created again", () => {
		beforeEach(() => {
			positions.holdHandlers();
		});

		it("reads the new position into the slots that handler leaves free", async () => {
			const twoSlots = ordersSubscription("refresh-cache", {
				delivery: DeliveryMode.Broadcast,
				slots: 2,
			});
			await positions.consumeThrough(consumer, twoSlots);
			server.state.append(orders, utf8Bytes("before the loss"), 0);
			await nextTurn();
			endAsLost(broker, twoSlots);
			await nextTurn();

			server.state.append(orders, utf8Bytes("after the loss"), 0);
			server.state.append(orders, utf8Bytes("past the slots"), 0);
			await nextTurn();

			expect(positions.delivered).toEqual([
				"before the loss",
				"after the loss",
			]);
		});
	});

	describe("when a handler still fills the only slot as the position is created again", () => {
		const oneSlot = ordersSubscription("refresh-cache", {
			delivery: DeliveryMode.Broadcast,
			slots: 1,
		});
		let handle: RunningConsumer;
		let release: () => void;

		beforeEach(async () => {
			release = positions.holdHandlers();
			handle = await positions.consumeThrough(consumer, oneSlot);
			server.state.append(orders, utf8Bytes("before the loss"), 0);
			await nextTurn();
			endAsLost(broker, oneSlot);
			await nextTurn();
			server.state.append(orders, utf8Bytes("after the loss"), 0);
			await nextTurn();
		});

		it("runs nothing beside it", () => {
			expect(positions.delivered).toEqual(["before the loss"]);
		});

		it("reads the new position once that handler ends", async () => {
			release();
			await nextTurn();

			expect(positions.delivered).toEqual([
				"before the loss",
				"after the loss",
			]);
		});

		it("reads nothing more once stopped, and leaves no position", async () => {
			const stopped = handle.stop();
			release();
			await stopped;

			expect({
				delivered: positions.delivered,
				positions: server.state.instancePositions(orders, 0),
			}).toEqual({ delivered: ["before the loss"], positions: [] });
		});
	});

	describe("when its first consumer fails to activate", () => {
		it("rejects with its error", async () => {
			const refused = new Error("activation refused");
			consumer = {
				prepare: async () =>
					preparedHandle({ activate: () => Promise.reject(refused) }),
			};

			const rejection = await rejectionOf(
				positions.consumeThrough(consumer, refreshCache),
			);

			expect(rejection).toBe(refused);
		});
	});

	describe("when its position is lost while it stops", () => {
		beforeEach(() => {
			consumer = new LosingOnStop(broker);
		});

		it("ends with the loss without creating the position again", async () => {
			const handle = await positions.consumeThrough(consumer, refreshCache);

			await handle.stop();

			expect({
				ended: await handle.lifetime.ended,
				created: positions.created,
				lost: positions.lost,
			}).toEqual({
				ended: {
					status: "terminal",
					reason: "lost",
					cause: anError(TopologyLostError),
				},
				created: [],
				lost: [],
			});
		});
	});

	describe("when its subscription was retired", () => {
		it("ends as retired without creating the position or recording a loss", async () => {
			positions.retireEach();
			const handle = await positions.consumeThrough(consumer, refreshCache);

			endAsLost(broker, refreshCache);

			expect({
				ended: await handle.lifetime.ended,
				created: positions.created,
				lost: positions.lost,
			}).toEqual({
				ended: { status: "terminal", reason: "retired" },
				created: [],
				lost: [],
			});
		});
	});

	describe("when the topic is gone too", () => {
		it("ends as lost, with no loss recorded for the position", async () => {
			positions.failNextRecreate(new TopologyLostError({ lost: ["messages"] }));
			const handle = await positions.consumeThrough(consumer, refreshCache);

			endAsLost(broker, refreshCache);

			expect([await handle.lifetime.ended, positions.lost]).toEqual([
				{
					status: "terminal",
					reason: "lost",
					cause: expect.any(TopologyLostError),
				},
				[],
			]);
		});
	});

	describe("when the credentials may not create the position again", () => {
		const denied = new TopologyWriteRefusedError("permission");

		beforeEach(() => positions.failNextRecreate(denied));

		it("ends as lacking a permission", async () => {
			const handle = await positions.consumeThrough(consumer, refreshCache);

			endAsLost(broker, refreshCache);

			expect(await handle.lifetime.ended).toEqual({
				status: "terminal",
				reason: "permission",
				cause: denied,
			});
		});

		it("records the loss of the position", async () => {
			const handle = await positions.consumeThrough(consumer, refreshCache);

			endAsLost(broker, refreshCache);
			await handle.lifetime.ended;

			expect(positions.lost).toEqual([refreshCache]);
		});
	});

	describe("when the credentials may not read whether its subscription was retired", () => {
		it("ends as lacking a permission, and creates no position", async () => {
			const denied = new TopologyReadRefusedError("permission");
			positions.failNextEndingRead(denied);
			const handle = await positions.consumeThrough(consumer, refreshCache);

			endAsLost(broker, refreshCache);

			expect([await handle.lifetime.ended, positions.created]).toEqual([
				{ status: "terminal", reason: "permission", cause: denied },
				[],
			]);
		});
	});

	describe("when stopped while it creates the position again", () => {
		let release: () => void;

		beforeEach(() => {
			release = positions.holdRecreates();
		});

		it("waits for the creation before it ends", async () => {
			const handle = await positions.consumeThrough(consumer, refreshCache);
			endAsLost(broker, refreshCache);
			await nextTurn();

			let stopped = false;
			void handle.stop().then(() => {
				stopped = true;
			});
			await nextTurn();

			expect(stopped).toBe(false);
		});

		it("leaves no position, and records the loss", async () => {
			const handle = await positions.consumeThrough(consumer, refreshCache);
			endAsLost(broker, refreshCache);
			await nextTurn();

			const stopped = handle.stop();
			release();
			await stopped;
			await nextTurn();

			expect({
				positions: server.state.instancePositions(orders, 0),
				lost: positions.lost,
				ended: await handle.lifetime.ended,
			}).toEqual({
				positions: [],
				lost: [refreshCache],
				ended: { status: "stopped" },
			});
		});
	});

	describe("when stopped while the consumer of the new position is prepared", () => {
		it("ends as stopped", async () => {
			const handle = await positions.consumeThrough(consumer, refreshCache);
			broker.holdPrepares(() => true);
			endAsLost(broker, refreshCache);
			await nextTurn();

			await handle.stop();

			expect(await handle.lifetime.ended).toEqual({ status: "stopped" });
		});
	});

	describe("when stopped while the consumer of the new position activates", () => {
		const unclosed = new Error("close failed");
		let activated: PromiseWithResolvers<void>;

		beforeEach(() => {
			activated = Promise.withResolvers();
			consumer = new AlteringLaterConsumers(broker, (prepared) => ({
				lifetime: prepared.lifetime,
				activate: () => activated.promise,
				stop: async () => {
					await prepared.stop();
					throw unclosed;
				},
			}));
		});

		it("rejects the stop with the error that consumer stops with", async () => {
			const handle = await positions.consumeThrough(consumer, refreshCache);
			endAsLost(broker, refreshCache);
			await nextTurn();

			const stopped = handle.stop();
			activated.resolve();

			expect(await rejectionOf(stopped)).toBe(unclosed);
		});
	});

	describe("when the consumer of the new position fails to activate and to stop", () => {
		const refused = new Error("activation refused");
		const unclosed = new Error("close failed");

		beforeEach(() => {
			consumer = new AlteringLaterConsumers(broker, (prepared) => ({
				lifetime: prepared.lifetime,
				activate: async () => {
					throw refused;
				},
				stop: async () => {
					await prepared.stop();
					throw unclosed;
				},
			}));
		});

		it("reports both failures", async () => {
			const handle = await positions.consumeThrough(consumer, refreshCache);
			const failures: unknown[] = [];
			handle.lifetime.observeReadFailures((cause) => failures.push(cause));

			endAsLost(broker, refreshCache);
			await nextTurn();

			expect(failures).toEqual([
				anError(RollbackFailedError, {
					failure: refused,
					rollback: unclosed,
				}),
			]);
		});
	});

	describe("when creating the position fails", () => {
		beforeEach(() => positions.failNextRecreate(new Error("connection reset")));

		it("reports the failure and keeps the subscription running", async () => {
			const handle = await positions.consumeThrough(consumer, refreshCache);
			const failures: unknown[] = [];
			handle.lifetime.observeReadFailures((cause) => failures.push(cause));

			endAsLost(broker, refreshCache);
			await nextTurn();

			expect({
				state: handle.lifetime.state,
				failures,
				created: positions.created,
			}).toEqual({
				state: { status: "running" },
				failures: [new Error("connection reset")],
				created: [],
			});
		});

		it("creates it again once the first reconnect delay, 125 ms at a mid-range draw, passes", async () => {
			const handle = await positions.consumeThrough(consumer, refreshCache);
			endAsLost(broker, refreshCache);
			await nextTurn();

			await elapse(clock, 124);
			const early = [handle.lifetime.state, positions.created.length];
			await elapse(clock, 1);

			expect({
				early,
				late: [handle.lifetime.state, positions.created.length],
			}).toEqual({
				early: [{ status: "running" }, 0],
				late: [{ status: "running" }, 1],
			});
		});

		describe("when stopped during the delay", () => {
			it("ends as stopped", async () => {
				const handle = await positions.consumeThrough(consumer, refreshCache);
				endAsLost(broker, refreshCache);
				await nextTurn();

				await handle.stop();
				await elapse(clock, MAX_RECONNECT_DELAY_MS);

				expect([await handle.lifetime.ended, positions.created]).toEqual([
					{ status: "stopped" },
					[],
				]);
			});
		});
	});

	describe("when stopped while it reads", () => {
		it("ends as stopped", async () => {
			const handle = await positions.consumeThrough(consumer, refreshCache);

			await handle.stop();

			expect(await handle.lifetime.ended).toEqual({ status: "stopped" });
		});
	});
});
