import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode, RetryPolicy, Subscription, Topic } from "../index";
import { MAX_RECONNECT_DELAY_MS } from "../mechanism/reconnect-delay";
import { DeliveredMessage } from "../ports/consumer";
import { TopologyLostError } from "../ports/topology-lost-error";
import { nextTurn } from "../test-support/event-loop-turn";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer, instancePositionKey } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { PositionRecreatingConsumer } from "./position-recreating-consumer";

const orders = new Topic("orders");
const refreshCache = new Subscription({
	topic: orders,
	namespace: "billing",
	name: "refresh-cache",
	handler: new RecordingHandler(),
	retry: new RetryPolicy({ maxAttempts: 1 }),
	delivery: DeliveryMode.Broadcast,
});
const charge = new Subscription({
	topic: orders,
	namespace: "billing",
	name: "charge",
	handler: new RecordingHandler(),
	retry: new RetryPolicy({ maxAttempts: 1 }),
	delivery: DeliveryMode.Competing,
});

const INSTANCE_ID = "0000000000000001";

describe(PositionRecreatingConsumer, () => {
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let recreations: Subscription[];
	let recreate: (sub: Subscription) => Promise<void>;
	let lost: Subscription[];
	let delivered: string[];

	beforeEach(async () => {
		server = new FakeServer();
		clock = new FakeClock();
		broker = server.connect({
			id: INSTANCE_ID,
			clock,
			random: new FakeRandom(),
		});
		await broker.connect(new AbortController().signal);
		recreations = [];
		recreate = async (sub) => {
			recreations.push(sub);
		};
		lost = [];
		delivered = [];
	});

	async function running(sub: Subscription) {
		const consumer = new PositionRecreatingConsumer({
			consumer: broker,
			recreate: (recreated) => recreate(recreated),
			lost: (subscription) => lost.push(subscription),
			clock,
			random: new FakeRandom(),
		});
		const handle = await consumer.prepare(
			sub,
			{ leaseMs: sub.leaseMs, removesAcknowledged: false },
			async (msg: DeliveredMessage) => {
				delivered.push(new TextDecoder().decode(msg.body));
				await msg.ack();
			},
		);
		await handle.activate();
		return handle;
	}

	function lose(sub: Subscription): void {
		broker.lose((affected) => affected.key() === sub.key());
	}

	function publish(body: string): void {
		server.append(orders, new TextEncoder().encode(body), 0);
	}

	it("creates a lost broadcast position again and reads the messages published after it", async () => {
		const handle = await running(refreshCache);
		lose(refreshCache);
		await nextTurn();

		publish("after the loss");
		await nextTurn();

		expect({
			recreated: recreations.map((sub) => sub.key()),
			state: handle.lifetime.state,
			delivered,
		}).toEqual({
			recreated: [refreshCache.key()],
			state: { status: "running" },
			delivered: ["after the loss"],
		});
	});

	it("records the lost broadcast position as a loss of unknown size once it is created again", async () => {
		await running(refreshCache);

		lose(refreshCache);
		await nextTurn();

		expect(lost.map((sub) => sub.key())).toEqual([refreshCache.key()]);
	});

	it("ends as stopped, without creating the position again, when stopped while it reads", async () => {
		const handle = await running(refreshCache);

		await handle.stop();

		expect([await handle.lifetime.terminal, recreations]).toEqual([
			{ status: "stopped" },
			[],
		]);
	});

	it("leaves a competing consumer's loss to end it", async () => {
		const handle = await running(charge);

		lose(charge);

		expect([await handle.lifetime.terminal, recreations]).toEqual([
			{
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			},
			[],
		]);
	});

	describe("when the topic is gone too", () => {
		it("ends as lost, with no loss recorded for the position", async () => {
			recreate = async () => {
				throw new TopologyLostError();
			};
			const handle = await running(refreshCache);

			lose(refreshCache);

			expect([await handle.lifetime.terminal, lost]).toEqual([
				{
					status: "terminal",
					reason: "lost",
					cause: expect.any(TopologyLostError),
				},
				[],
			]);
		});
	});

	describe("when stopped while it creates the position again", () => {
		let release: () => void;

		beforeEach(() => {
			const held = Promise.withResolvers<void>();
			release = held.resolve;
			recreate = async (sub) => {
				await held.promise;
				server.group(
					instancePositionKey({ subscription: sub, instanceId: INSTANCE_ID }),
					sub,
				);
			};
		});

		it("waits for the creation before it ends", async () => {
			const handle = await running(refreshCache);
			lose(refreshCache);
			await nextTurn();

			let stopped = false;
			void handle.stop().then(() => {
				stopped = true;
			});
			await nextTurn();

			expect(stopped).toBe(false);
		});

		it("leaves no position and records no loss", async () => {
			const handle = await running(refreshCache);
			lose(refreshCache);
			await nextTurn();

			const stopped = handle.stop();
			release();
			await stopped;
			await nextTurn();

			expect({
				positions: server.instancePositions(orders, 0),
				lost,
				terminal: await handle.lifetime.terminal,
			}).toEqual({ positions: [], lost: [], terminal: { status: "stopped" } });
		});
	});

	describe("when creating the position fails", () => {
		let refusals: number;

		beforeEach(() => {
			refusals = 0;
			recreate = async (sub) => {
				if (refusals < 1) {
					refusals += 1;
					throw new Error("connection reset");
				}
				recreations.push(sub);
			};
		});

		it("reports the failure and stays stalled until the reconnect delay passes", async () => {
			const handle = await running(refreshCache);
			const failures: unknown[] = [];
			handle.lifetime.observeReadFailures((cause) => failures.push(cause));

			lose(refreshCache);
			await nextTurn();

			expect([handle.lifetime.state, failures, recreations]).toEqual([
				{ status: "stalled" },
				[new Error("connection reset")],
				[],
			]);
		});

		it("creates it again once the reconnect delay passes", async () => {
			const handle = await running(refreshCache);
			lose(refreshCache);
			await nextTurn();

			clock.advance(MAX_RECONNECT_DELAY_MS);
			await nextTurn();

			expect([handle.lifetime.state, recreations.length]).toEqual([
				{ status: "running" },
				1,
			]);
		});

		it("ends as stopped when stopped during the delay", async () => {
			const handle = await running(refreshCache);
			lose(refreshCache);
			await nextTurn();

			await handle.stop();
			clock.advance(MAX_RECONNECT_DELAY_MS);
			await nextTurn();

			expect([await handle.lifetime.terminal, recreations]).toEqual([
				{ status: "stopped" },
				[],
			]);
		});
	});
});
