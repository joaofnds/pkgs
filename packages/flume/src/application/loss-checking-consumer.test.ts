import { beforeEach, describe, expect, it } from "bun:test";
import { ConsumerOutcome } from "../ports/consumer-observation";
import { TopologyLostError } from "../ports/topology-lost-error";
import { connectedBroker } from "../test-support/connected-broker";
import { endAsLost } from "../test-support/end-as-lost";
import { nextTurn } from "../test-support/event-loop-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ScriptedEnding } from "../test-support/scripted-ending";
import { consume } from "../testing/consume";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import {
	LOSS_CHECK_DEADLINE_MS,
	LossCheckingConsumer,
} from "./loss-checking-consumer";

const charge = ordersSubscription("charge");

describe(LossCheckingConsumer, () => {
	let clock: FakeClock;
	let broker: FakeBroker;
	let ending: ScriptedEnding;
	let consumer: LossCheckingConsumer;

	beforeEach(async () => {
		clock = new FakeClock();
		broker = await connectedBroker(new FakeServer(), { clock });
		ending = new ScriptedEnding();
		consumer = new LossCheckingConsumer(broker, ending.read, clock);
	});

	it("ends as retired when the record says the subscription is retired", async () => {
		const handle = await consume(consumer, charge, async () => {});
		endAsLost(broker, charge);

		ending.answers("retired");

		expect(await handle.lifetime.terminal).toEqual({
			status: "terminal",
			reason: "retired",
		});
	});

	it("ends as lost when the record says the subscription is active", async () => {
		const handle = await consume(consumer, charge, async () => {});
		endAsLost(broker, charge);

		ending.answers("lost");

		expect(await handle.lifetime.terminal).toEqual({
			status: "terminal",
			reason: "lost",
			cause: expect.any(TopologyLostError),
		});
	});

	it("shows the subscription running while it reads the record", async () => {
		const handle = await consume(consumer, charge, async () => {});

		endAsLost(broker, charge);

		expect(handle.lifetime.state).toEqual({ status: "running" });
	});

	it("tells each terminal observer the checked ending", async () => {
		const handle = await consume(consumer, charge, async () => {});
		const observed: ConsumerOutcome[] = [];
		handle.lifetime.observeTerminal((outcome) => observed.push(outcome));
		endAsLost(broker, charge);

		ending.answers("retired");
		await handle.lifetime.terminal;
		await nextTurn();

		expect(observed).toEqual([{ status: "terminal", reason: "retired" }]);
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
		it("ends as lost", async () => {
			const handle = await consume(consumer, charge, async () => {});
			endAsLost(broker, charge);

			ending.fails(new Error("control connection reset"));

			expect(await handle.lifetime.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "lost" }),
			);
		});
	});

	describe("when the record read outlasts its deadline", () => {
		it("ends as lost", async () => {
			const handle = await consume(consumer, charge, async () => {});
			endAsLost(broker, charge);
			await nextTurn();

			clock.advance(LOSS_CHECK_DEADLINE_MS);

			expect(await handle.lifetime.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "lost" }),
			);
		});
	});
});
