import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode, RetryPolicy, Subscription, Topic } from "../index";
import { ConsumerOutcome } from "../ports/consumer-observation";
import { TopologyLostError } from "../ports/topology-lost-error";
import { nextTurn } from "../test-support/event-loop-turn";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import {
	LOSS_CHECK_DEADLINE_MS,
	LossCheckingConsumer,
} from "./loss-checking-consumer";
import { TopologyEndReason } from "./topology-end";

const charge = new Subscription({
	topic: new Topic("orders"),
	namespace: "billing",
	name: "charge",
	handler: new RecordingHandler(),
	retry: new RetryPolicy({ maxAttempts: 1 }),
	delivery: DeliveryMode.Competing,
});

describe(LossCheckingConsumer, () => {
	let clock: FakeClock;
	let broker: FakeBroker;
	let ending: PromiseWithResolvers<TopologyEndReason>;
	let checks: number;

	beforeEach(async () => {
		clock = new FakeClock();
		broker = new FakeServer().connect({
			id: "0000000000000001",
			clock,
			random: new FakeRandom(),
		});
		await broker.connect(new AbortController().signal);
		ending = Promise.withResolvers();
		checks = 0;
	});

	async function running() {
		const consumer = new LossCheckingConsumer(
			broker,
			() => {
				checks += 1;
				return ending.promise;
			},
			clock,
		);
		const handle = await consumer.prepare(
			charge,
			{ leaseMs: charge.leaseMs, removesAcknowledged: false },
			async () => {},
		);
		await handle.activate();
		return handle;
	}

	function lose(): void {
		broker.lose((sub) => sub.key() === charge.key());
	}

	it("ends as retired when the record says the subscription is retired", async () => {
		const handle = await running();
		lose();

		ending.resolve("retired");

		expect(await handle.lifetime.terminal).toEqual({
			status: "terminal",
			reason: "retired",
		});
	});

	it("ends as lost when the record says the subscription is active", async () => {
		const handle = await running();
		lose();

		ending.resolve("lost");

		expect(await handle.lifetime.terminal).toEqual({
			status: "terminal",
			reason: "lost",
			cause: expect.any(TopologyLostError),
		});
	});

	it("reports the subscription stalled while it reads the record", async () => {
		const handle = await running();

		lose();

		expect(handle.lifetime.state).toEqual({ status: "stalled" });
	});

	it("tells each terminal observer the checked ending", async () => {
		const handle = await running();
		const observed: ConsumerOutcome[] = [];
		handle.lifetime.observeTerminal((outcome) => observed.push(outcome));
		lose();

		ending.resolve("retired");
		await handle.lifetime.terminal;
		await nextTurn();

		expect(observed).toEqual([{ status: "terminal", reason: "retired" }]);
	});

	it("reads the record once for every observer", async () => {
		const handle = await running();
		handle.lifetime.observeTerminal(() => {});
		handle.lifetime.observeTerminal(() => {});
		lose();

		ending.resolve("retired");
		await handle.lifetime.terminal;

		expect(checks).toBe(1);
	});

	it("passes a stop through without reading the record", async () => {
		const handle = await running();

		await handle.stop();

		expect([await handle.lifetime.terminal, checks]).toEqual([
			{ status: "stopped" },
			0,
		]);
	});

	describe("when an observer detaches during the read", () => {
		it("tells it nothing", async () => {
			const handle = await running();
			const observed: ConsumerOutcome[] = [];
			const detach = handle.lifetime.observeTerminal((outcome) =>
				observed.push(outcome),
			);
			lose();

			detach();
			ending.resolve("retired");
			await handle.lifetime.terminal;
			await nextTurn();

			expect(observed).toEqual([]);
		});
	});

	describe("when the record read fails", () => {
		it("ends as lost", async () => {
			const handle = await running();
			lose();

			ending.reject(new Error("control connection reset"));

			expect(await handle.lifetime.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "lost" }),
			);
		});
	});

	describe("when the record read outlasts its deadline", () => {
		it("ends as lost", async () => {
			const handle = await running();
			lose();
			await nextTurn();

			clock.advance(LOSS_CHECK_DEADLINE_MS);

			expect(await handle.lifetime.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "lost" }),
			);
		});
	});
});
