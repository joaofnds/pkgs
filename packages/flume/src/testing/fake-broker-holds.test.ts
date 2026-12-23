import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_LEASE_MS } from "../domain/subscription";
import {
	BrokerClosedError,
	CloseIncompleteError,
	DeliveryMode,
	EventId,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { billingSubscription } from "../test-support/billing-subscription";
import { confirmHeld } from "../test-support/confirm-held";
import { connectedBroker } from "../test-support/connected-broker";
import { settlesWithinATurn } from "../test-support/event-loop-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { rejectionOf } from "../test-support/rejection-of";
import { consume } from "./consume";
import { FakeBroker } from "./fake-broker";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeClock } from "./fake-clock";
import { FakeRandom } from "./fake-random";
import { FakeServer } from "./fake-server";

const INSTANCE = "0000000000000001";

describe(FakeBroker, () => {
	const sub = billingSubscription({
		topic: "user.created",
		name: "send-email",
	});
	const eventId = new EventId({ producer: "billing", value: "order-42" });
	let clock: FakeClock;
	let server: FakeServer;
	let broker: FakeBroker;

	beforeEach(async () => {
		clock = new FakeClock();
		server = new FakeServer();
		broker = await connectedBroker(server, { clock });
		await consume(broker, sub, async () => {});
	});

	describe("when holding closes", () => {
		let held: FakeBroker;

		beforeEach(async () => {
			held = await connectedBroker(new FakeServer(), { clock });
			held.holdCloses();
		});

		it("rejects naming the fake connection once its signal aborts", async () => {
			const deadline = new AbortController();
			const reason = new Error("stop deadline");
			const closing = rejectionOf(held.close(deadline.signal));

			deadline.abort(reason);

			expect(await closing).toEqual(
				anError(CloseIncompleteError, {
					outstanding: ["fake connection"],
					cause: reason,
				}),
			);
		});

		describe("while a close is held", () => {
			let release: AbortController;
			let closing: Promise<unknown>;

			beforeEach(() => {
				release = new AbortController();
				closing = rejectionOf(held.close(release.signal));
			});

			afterEach(async () => {
				release.abort();
				await closing;
			});

			it("reads disconnected", () => {
				expect(held.connected).toBe(false);
			});

			it("holds a second close open with the first", async () => {
				const second = held.close(new AbortController().signal);

				expect(await settlesWithinATurn(second)).toBe(false);
			});

			it("ends a second close once the first gives up", async () => {
				const second = held.close(new AbortController().signal);

				release.abort();

				expect(await settlesWithinATurn(second)).toBe(true);
			});
		});

		it("closes at once a broker whose close it already ended", async () => {
			const deadline = new AbortController();
			const first = rejectionOf(held.close(deadline.signal));
			deadline.abort();
			await first;

			const again = held.close(new AbortController().signal);

			expect(await settlesWithinATurn(again)).toBe(true);
		});
	});

	it("refuses a close while a consumer it was never asked to stop runs", async () => {
		expect(
			await rejectionOf(broker.close(new AbortController().signal)),
		).toEqual(
			anError(FakeBrokerMisuseError, {
				misuse: "closed-with-running-consumers",
			}),
		);
	});

	describe("when holding consumer stops", () => {
		let held: FakeBroker;
		let stopping: Promise<unknown>;

		beforeEach(async () => {
			held = await connectedBroker(new FakeServer(), { clock });

			const consumer = await consume(held, sub, async () => {});

			held.holdConsumerStops();
			stopping = rejectionOf(consumer.stop());
		});

		afterEach(async () => {
			await held.close(new AbortController().signal);
			await stopping;
		});

		it("keeps a consumer's stop pending", async () => {
			expect(await settlesWithinATurn(stopping)).toBe(false);
		});

		it("rejects a held consumer stop once it closes", async () => {
			await held.close(new AbortController().signal);

			expect(await stopping).toEqual(anError(BrokerClosedError));
		});
	});

	describe("when holding the consumer preparations a predicate selects", () => {
		const terms = { leaseMs: DEFAULT_LEASE_MS, removesAcknowledged: false };
		let held: FakeBroker;

		beforeEach(async () => {
			held = await connectedBroker(new FakeServer(), { clock });
			held.holdPrepares((prepared) => prepared.name === sub.name);
		});

		afterEach(() => held.close(new AbortController().signal));

		it("keeps a selected preparation pending", async () => {
			const preparing = rejectionOf(
				held.prepare(sub, terms, async () => {}, new AbortController().signal),
			);

			expect(await settlesWithinATurn(preparing)).toBe(false);
		});

		it("prepares a consumer the predicate leaves out", async () => {
			const preparing = held.prepare(
				ordersSubscription("audit"),
				terms,
				async () => {},
				new AbortController().signal,
			);

			expect(await settlesWithinATurn(preparing)).toBe(true);
			expect(await preparing).toBeDefined();
		});
	});

	describe("when a broadcast consumer stops after the broker closed", () => {
		const broadcast = ordersSubscription("refresh-cache", {
			delivery: DeliveryMode.Broadcast,
		});
		let closed: FakeServer;
		let stopping: Promise<unknown>;

		beforeEach(async () => {
			closed = new FakeServer();

			const closing = await connectedBroker(closed, { clock });
			const consumer = await closing.prepare(
				broadcast,
				{ leaseMs: broadcast.leaseMs, removesAcknowledged: false },
				async () => {},
				new AbortController().signal,
			);

			await closing.close(new AbortController().signal);

			stopping = rejectionOf(consumer.stop());
		});

		it("rejects the stop", async () => {
			expect(await stopping).toEqual(anError(BrokerClosedError));
		});

		it("leaves the position on the server", async () => {
			await stopping;

			expect(closed.instancePositions(broadcast.topic, 0)).toHaveLength(1);
		});
	});

	describe("when holding connects", () => {
		let held: FakeBroker;

		beforeEach(() => {
			held = new FakeServer().connect({
				id: INSTANCE,
				clock,
				random: new FakeRandom(),
			});
			held.holdConnects();
		});

		it("rejects a connect with its signal's reason once the signal aborts", async () => {
			const dial = new AbortController();
			const reason = new Error("gave up");
			const connecting = rejectionOf(held.connect(dial.signal));

			dial.abort(reason);

			expect([await connecting, held.connected]).toEqual([reason, false]);
		});

		it("keeps the dial open until it closes", async () => {
			const dial = new AbortController();
			const connecting = rejectionOf(held.connect(dial.signal));
			dial.abort();
			await connecting;

			const dialling = held.dialling;
			await held.close(new AbortController().signal);

			expect([dialling, held.dialling]).toEqual([true, false]);
		});

		it("rejects a connect a close overtook", async () => {
			const connecting = rejectionOf(
				held.connect(new AbortController().signal),
			);

			await held.close(new AbortController().signal);

			expect([await connecting, held.connected]).toEqual([
				anError(BrokerClosedError),
				false,
			]);
		});
	});

	describe("when holding topology replies", () => {
		let held: FakeBroker;

		beforeEach(async () => {
			held = await connectedBroker(new FakeServer(), { clock });
			held.holdTopology();
		});

		afterEach(() => held.close(new AbortController().signal));

		it("keeps a topology call pending", async () => {
			const reading = rejectionOf(held.topology.serverTime());

			expect(await settlesWithinATurn(reading)).toBe(false);
		});

		it("rejects a held topology call once it closes", async () => {
			const reading = rejectionOf(held.topology.serverTime());

			await held.close(new AbortController().signal);

			expect(await reading).toEqual(anError(BrokerClosedError));
		});
	});

	describe("when holding publishes", () => {
		beforeEach(() => broker.holdPublishes());

		afterEach(() => confirmHeld(broker));

		it("records a held publish once it is confirmed", async () => {
			const publishing = broker.publish(
				new Topic("a"),
				new Uint8Array([1]),
				eventId,
			);
			await broker.publishesHeld(1);

			broker.heldPublishes[0].confirm();
			await publishing;

			expect(broker.publishedTo("a")).toHaveLength(1);
		});

		it("rejects a held publish with the error it fails with, recording nothing", async () => {
			const seeded = new Error("broker down");
			const publishing = broker.publish(
				new Topic("a"),
				new Uint8Array([1]),
				eventId,
			);
			await broker.publishesHeld(1);

			broker.heldPublishes[0].fail(seeded);

			expect(await rejectionOf(publishing)).toBe(seeded);
			expect(broker.published).toHaveLength(0);
		});

		it("resolves a wait for held publishes already held", async () => {
			void broker.publish(new Topic("a"), new Uint8Array([1]), eventId);
			void broker.publish(new Topic("b"), new Uint8Array([2]), eventId);

			await broker.publishesHeld(2);

			expect(broker.heldPublishes.map((held) => held.topic.name)).toEqual([
				"a",
				"b",
			]);
		});
	});
});
