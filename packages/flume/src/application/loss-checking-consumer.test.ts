import { beforeEach, describe, expect, it } from "bun:test";
import { RunningConsumer } from "../ports/consumer";
import { TopologyLostError } from "../ports/topology-lost-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { anError } from "../test-support/an-error";
import { elapse } from "../test-support/elapse";
import { nextTurn } from "../test-support/next-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { preparedHandle } from "../test-support/prepared-handle";
import { rejectionOf } from "../test-support/rejection-of";
import { ScriptedEnding } from "../test-support/scripted-ending";
import { consume } from "../testing/consume";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { LossCheckingConsumer } from "./loss-checking-consumer";

const MIDDLE_JITTER = 0.5;
const FIRST_RETRY_DELAY_MS = 125;

const charge = ordersSubscription("charge");

describe(LossCheckingConsumer, () => {
	const loss = new TopologyLostError({ lost: ["messages"] });
	let clock: FakeClock;
	let reading: ReturnType<typeof preparedHandle>;
	let ending: ScriptedEnding;
	let consumer: LossCheckingConsumer;

	beforeEach(() => {
		clock = new FakeClock();
		reading = preparedHandle();
		ending = new ScriptedEnding();
		consumer = new LossCheckingConsumer({
			consumer: { prepare: async () => reading },
			endingOf: ending.read,
			clock,
			random: new FakeRandom(MIDDLE_JITTER),
		});
	});

	it("shows the subscription running while it reads the record", async () => {
		const handle = await consume(consumer, charge, async () => {});

		reading.lifetime.fail("lost", loss);

		expect(handle.lifetime.state).toEqual({ status: "running" });
	});

	it("passes a stop through without reading the record", async () => {
		const handle = await consume(consumer, charge, async () => {});

		await handle.stop();

		expect([await handle.lifetime.terminal, ending.reads]).toEqual([
			{ status: "stopped" },
			0,
		]);
	});

	it("passes on a failed read and a failed sweep", async () => {
		const handle = await consume(consumer, charge, async () => {});
		const failures: unknown[] = [];
		handle.lifetime.observeReadFailures((cause) => failures.push(cause));
		handle.lifetime.observeSweepFailures((cause) => failures.push(cause));

		reading.lifetime.readFailed("read cut off");
		reading.lifetime.sweepFailed("sweep refused");

		expect(failures).toEqual(["read cut off", "sweep refused"]);
	});

	describe("when the consumer fails to activate", () => {
		it("rejects with its error", async () => {
			const refused = new Error("activation refused");
			reading = preparedHandle({ activate: () => Promise.reject(refused) });

			const rejection = await rejectionOf(
				consume(consumer, charge, async () => {}),
			);

			expect(rejection).toBe(refused);
		});
	});

	describe("when the consumer ends for a reason other than a loss", () => {
		it("ends with that reason without reading the record", async () => {
			const cause = new Error("delivery refused");
			const handle = await consume(consumer, charge, async () => {});

			reading.lifetime.fail("failed", cause);

			expect({
				terminal: await handle.lifetime.terminal,
				reads: ending.reads,
			}).toEqual({
				terminal: { status: "terminal", reason: "failed", cause },
				reads: 0,
			});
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
			reading.lifetime.fail("lost", loss);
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
			reading.lifetime.fail("lost", loss);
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

	describe("when the record has not answered for 30 seconds", () => {
		let handle: RunningConsumer;
		let failures: unknown[];

		beforeEach(async () => {
			handle = await consume(consumer, charge, async () => {});
			failures = [];
			handle.lifetime.observeReadFailures((cause) => failures.push(cause));
			reading.lifetime.fail("lost", loss);
			await nextTurn();

			await elapse(clock, 30_000);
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
					deadlineMs: 30_000,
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
			reading.lifetime.fail("lost", loss);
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
			reading.lifetime.fail("lost", loss);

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
			reading.lifetime.fail("lost", loss);

			ending.answers("lost");

			expect(await handle.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			});
		});
	});
});
