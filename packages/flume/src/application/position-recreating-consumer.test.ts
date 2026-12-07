import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode, RetryPolicy, Subscription, Topic } from "../index";
import { MAX_RECONNECT_DELAY_MS } from "../mechanism/reconnect-delay";
import {
	Consumer,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";
import { ConsumerRollbackFailedError } from "../ports/consumer-rollback-failed-error";
import { TopologyLostError } from "../ports/topology-lost-error";
import { anError } from "../test-support/an-error";
import { nextTurn } from "../test-support/event-loop-turn";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer, instancePositionKey } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { PositionRecreatingConsumer } from "./position-recreating-consumer";
import { TopologyEndReason } from "./topology-end";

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
	let consumer: Consumer;
	let recreations: Subscription[];
	let ending: (sub: Subscription) => Promise<TopologyEndReason>;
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
		consumer = broker;
		recreations = [];
		ending = async () => "lost";
		recreate = async (sub) => {
			recreations.push(sub);
		};
		lost = [];
		delivered = [];
	});

	async function running(sub: Subscription) {
		const recreating = new PositionRecreatingConsumer({
			consumer,
			endingOf: (sub) => ending(sub),
			recreate: (recreated) => recreate(recreated),
			lost: (subscription) => lost.push(subscription),
			clock,
			random: new FakeRandom(),
		});
		const handle = await recreating.prepare(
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

	it("ends as stopped when stopped while it reads", async () => {
		const handle = await running(refreshCache);

		await handle.stop();

		expect(await handle.lifetime.terminal).toEqual({ status: "stopped" });
	});

	describe("when its position is lost while it stops", () => {
		beforeEach(() => {
			consumer = new LosingOnStop(broker);
		});

		it("ends with the loss without creating the position again", async () => {
			const handle = await running(refreshCache);

			await handle.stop();

			expect([await handle.lifetime.terminal, recreations, lost]).toEqual([
				{
					status: "terminal",
					reason: "lost",
					cause: anError(TopologyLostError),
				},
				[],
				[],
			]);
		});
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

	describe("when its subscription was retired", () => {
		it("ends as retired without creating the position or recording a loss", async () => {
			ending = async () => "retired";
			const handle = await running(refreshCache);

			lose(refreshCache);

			expect([await handle.lifetime.terminal, recreations, lost]).toEqual([
				{ status: "terminal", reason: "retired" },
				[],
				[],
			]);
		});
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

	describe("when the consumer of the new position fails to activate and to stop", () => {
		const refused = new Error("activation refused");
		const unclosed = new Error("close failed");

		beforeEach(() => {
			consumer = new FailingAfterFirst(broker, {
				activation: refused,
				rollback: unclosed,
			});
		});

		it("reports both failures", async () => {
			const handle = await running(refreshCache);
			const failures: unknown[] = [];
			handle.lifetime.observeReadFailures((cause) => failures.push(cause));

			lose(refreshCache);
			await nextTurn();

			expect(failures).toEqual([
				anError(ConsumerRollbackFailedError, {
					failure: refused,
					rollback: unclosed,
				}),
			]);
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

		it("reports the failure and keeps the subscription running until the reconnect delay passes", async () => {
			const handle = await running(refreshCache);
			const failures: unknown[] = [];
			handle.lifetime.observeReadFailures((cause) => failures.push(cause));

			lose(refreshCache);
			await nextTurn();

			expect([handle.lifetime.state, failures, recreations]).toEqual([
				{ status: "running" },
				[new Error("connection reset")],
				[],
			]);
		});

		it("creates it again once the first reconnect delay, 125 ms at a mid-range draw, passes", async () => {
			const handle = await running(refreshCache);
			lose(refreshCache);
			await nextTurn();

			clock.advance(124);
			await nextTurn();
			const early = [handle.lifetime.state, recreations.length];
			clock.advance(1);
			await nextTurn();

			expect({
				early,
				late: [handle.lifetime.state, recreations.length],
			}).toEqual({
				early: [{ status: "running" }, 0],
				late: [{ status: "running" }, 1],
			});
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

/** Prepares the first consumer as the broker does, and every later one to fail its activation and then its stop. */
class FailingAfterFirst implements Consumer {
	private prepared = 0;

	private readonly activation: Error;
	private readonly rollback: Error;

	constructor(
		private readonly broker: Consumer,
		failures: { readonly activation: Error; readonly rollback: Error },
	) {
		this.activation = failures.activation;
		this.rollback = failures.rollback;
	}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.broker.prepare(sub, terms, deliver, signal);
		this.prepared += 1;
		if (this.prepared === 1) return prepared;

		return {
			lifetime: prepared.lifetime,
			activate: async () => {
				throw this.activation;
			},
			stop: async () => {
				await prepared.stop();
				throw this.rollback;
			},
		};
	}
}

/** Prepares consumers as the broker does, except that stopping one first loses its position, as a read in flight sees a broadcast position the stop deletes. */
class LosingOnStop implements Consumer {
	constructor(private readonly broker: FakeBroker) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.broker.prepare(sub, terms, deliver, signal);

		return {
			lifetime: prepared.lifetime,
			activate: () => prepared.activate(),
			stop: async () => {
				this.broker.lose((lost) => lost.key() === sub.key());
				await prepared.stop();
			},
		};
	}
}
