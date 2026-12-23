import { beforeEach, describe, expect, it } from "bun:test";
import { RunningConsumer } from "../ports/consumer";
import { ConsumerOutcome } from "../ports/consumer-observation";
import { TopologyLostError } from "../ports/topology-lost-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { anError } from "../test-support/an-error";
import { connectedBroker } from "../test-support/connected-broker";
import { elapse } from "../test-support/elapse";
import { endAsLost } from "../test-support/end-as-lost";
import { nextTurn } from "../test-support/next-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ScriptedEnding } from "../test-support/scripted-ending";
import { consume } from "../testing/consume";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import {
	LOSS_CHECK_DEADLINE_MS,
	LossCheckingConsumer,
} from "./loss-checking-consumer";

const MIDDLE_JITTER = 0.5;
const FIRST_RETRY_DELAY_MS = 125;

const charge = ordersSubscription("charge");

describe(LossCheckingConsumer, () => {
	let clock: FakeClock;
	let broker: FakeBroker;
	let ending: ScriptedEnding;
	let consumer: LossCheckingConsumer;

	beforeEach(async () => {
		clock = new FakeClock();
		broker = await connectedBroker(new FakeServer(), { clock });
		broker.server.createTopic(charge.topic);
		broker.server.createPosition(charge, "new");
		ending = new ScriptedEnding();
		consumer = new LossCheckingConsumer({
			consumer: broker,
			endingOf: ending.read,
			clock,
			random: new FakeRandom(MIDDLE_JITTER),
		});
	});

	it("shows the subscription running while it reads the record", async () => {
		const handle = await consume(consumer, charge, async () => {});

		endAsLost(broker, charge);

		expect(handle.lifetime.state).toEqual({ status: "running" });
	});

	it("tells each terminal observer the checked ending", async () => {
		const handle = await consume(consumer, charge, async () => {});
		const observed: [string, ConsumerOutcome][] = [];
		handle.lifetime.observeTerminal((outcome) =>
			observed.push(["first", outcome]),
		);
		handle.lifetime.observeTerminal((outcome) =>
			observed.push(["second", outcome]),
		);
		endAsLost(broker, charge);

		ending.answers("retired");
		await handle.lifetime.terminal;
		await nextTurn();

		const retired = { status: "terminal", reason: "retired" } as const;

		expect(observed).toEqual([
			["first", retired],
			["second", retired],
		]);
	});

	it("reads the record once for every observer", async () => {
		const handle = await consume(consumer, charge, async () => {});
		handle.lifetime.observeTerminal(() => {});
		handle.lifetime.observeTerminal(() => {});
		endAsLost(broker, charge);

		ending.answers("retired");
		await handle.lifetime.terminal;

		expect(ending.reads).toBe(1);
	});

	it("passes a stop through without reading the record", async () => {
		const handle = await consume(consumer, charge, async () => {});

		await handle.stop();

		expect([await handle.lifetime.terminal, ending.reads]).toEqual([
			{ status: "stopped" },
			0,
		]);
	});

	describe("when an observer detaches during the read", () => {
		it("tells it nothing", async () => {
			const handle = await consume(consumer, charge, async () => {});
			const observed: ConsumerOutcome[] = [];
			const detach = handle.lifetime.observeTerminal((outcome) =>
				observed.push(outcome),
			);
			endAsLost(broker, charge);

			detach();
			ending.answers("retired");
			await handle.lifetime.terminal;
			await nextTurn();

			expect(observed).toEqual([]);
		});
	});

	describe("when the record read fails", () => {
		const reset = new Error("control connection reset");
		let handle: RunningConsumer;
		let failures: unknown[];

		beforeEach(async () => {
			handle = await consume(consumer, charge, async () => {});
			failures = [];
			handle.lifetime.observeReadFailures((cause) => failures.push(cause));
			endAsLost(broker, charge);
			await nextTurn();

			ending.failsOnce(reset);
			await nextTurn();
		});

		it("reports the failure", () => {
			expect(failures).toEqual([reset]);
		});

		it("reads the record again after a delay and ends with its answer", async () => {
			ending.answers("retired");

			await elapse(clock, FIRST_RETRY_DELAY_MS);

			expect(await handle.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "retired",
			});
		});
	});

	describe("when the credentials may not read the record", () => {
		const denied = new TopologyReadRefusedError("permission");
		let handle: RunningConsumer;
		let failures: unknown[];

		beforeEach(async () => {
			handle = await consume(consumer, charge, async () => {});
			failures = [];
			handle.lifetime.observeReadFailures((cause) => failures.push(cause));
			endAsLost(broker, charge);
			await nextTurn();

			ending.failsOnce(denied);
			await nextTurn();
		});

		it("ends as lost without reading it again", async () => {
			expect([await handle.lifetime.terminal, ending.reads]).toEqual([
				expect.objectContaining({ status: "terminal", reason: "lost" }),
				1,
			]);
		});

		it("reports the refusal", () => {
			expect(failures).toEqual([denied]);
		});
	});

	describe("when the record read outlasts its deadline", () => {
		let handle: RunningConsumer;
		let failures: unknown[];

		beforeEach(async () => {
			handle = await consume(consumer, charge, async () => {});
			failures = [];
			handle.lifetime.observeReadFailures((cause) => failures.push(cause));
			endAsLost(broker, charge);
			await nextTurn();

			await elapse(clock, LOSS_CHECK_DEADLINE_MS);
		});

		it("ends as lost", async () => {
			expect(await handle.lifetime.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "lost" }),
			);
		});

		it("reports the deadline it passed", () => {
			expect(failures).toEqual([
				anError(DeadlineExceededError, {
					operation: "loss-check",
					deadlineMs: LOSS_CHECK_DEADLINE_MS,
				}),
			]);
		});
	});

	describe("when stopped during the read", () => {
		let handle: RunningConsumer;
		let failures: unknown[];

		beforeEach(async () => {
			handle = await consume(consumer, charge, async () => {});
			failures = [];
			handle.lifetime.observeReadFailures((cause) => failures.push(cause));
			endAsLost(broker, charge);
			await nextTurn();

			await handle.stop();
		});

		it("ends as lost without waiting for the read", async () => {
			expect(await handle.lifetime.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "lost" }),
			);
		});

		it("reports nothing and leaves no timer", async () => {
			await nextTurn();

			expect({ failures, timers: clock.pendingTimers }).toEqual({
				failures: [],
				timers: 0,
			});
		});
	});

	describe("when the record says the subscription is retired", () => {
		it("ends as retired", async () => {
			const handle = await consume(consumer, charge, async () => {});
			endAsLost(broker, charge);

			ending.answers("retired");

			expect(await handle.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "retired",
			});
		});
	});

	describe("when the record says the subscription is active", () => {
		it("ends as lost", async () => {
			const handle = await consume(consumer, charge, async () => {});
			endAsLost(broker, charge);

			ending.answers("lost");

			expect(await handle.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			});
		});
	});
});
