import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TopicDeclaration } from "../adapter";
import {
	BrokerClosedError,
	CloseIncompleteError,
	DeliveryMode,
	EventId,
	Retention,
	Topic,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { billingSubscription } from "../test-support/billing-subscription";
import { confirmHeld } from "../test-support/confirm-held";
import { connectedBroker } from "../test-support/connected-broker";
import { consumeDeclared } from "../test-support/consume-declared";
import { MOVE_EVERY_FRAME } from "../test-support/move-every-frame";
import { ordersSubscription } from "../test-support/orders-subscription";
import { rejectionOf } from "../test-support/rejection-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { windowSweep } from "../test-support/window-sweep";
import { consumerTerms } from "./consumer-terms";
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
		await consumeDeclared(broker, sub, async () => {});
	});

	describe("when a close comes too early", () => {
		it("refuses a close while a consumer it was never asked to stop runs", async () => {
			expect(
				await rejectionOf(broker.close(new AbortController().signal)),
			).toEqual(
				anError(FakeBrokerMisuseError, {
					misuse: "closed-with-running-consumers",
				}),
			);
		});

		it("rejects a connect a close overtook before the broker answered it", async () => {
			const dialled = new FakeServer().connect({
				id: INSTANCE,
				clock,
				random: new FakeRandom(),
			});
			const connecting = rejectionOf(
				dialled.connect(new AbortController().signal),
			);

			await dialled.close(new AbortController().signal);

			expect([await connecting, dialled.connected]).toEqual([
				anError(BrokerClosedError),
				false,
			]);
		});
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

		it("closes at once a broker whose close it already ended", async () => {
			const deadline = new AbortController();
			const first = rejectionOf(held.close(deadline.signal));
			deadline.abort();
			await first;

			const again = held.close(new AbortController().signal);

			expect(await settlesWithinATurn(again)).toBe(true);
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
	});

	describe("when holding consumer stops", () => {
		let held: FakeBroker;
		let stopping: Promise<unknown>;

		beforeEach(async () => {
			held = await connectedBroker(new FakeServer(), { clock });

			const consumer = await consumeDeclared(held, sub, async () => {});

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
		let held: FakeBroker;

		beforeEach(async () => {
			held = await connectedBroker(new FakeServer(), { clock });
			held.holdPrepares((prepared) => prepared.name === sub.name);
		});

		afterEach(() => held.close(new AbortController().signal));

		it("keeps a selected preparation pending", async () => {
			const preparing = rejectionOf(
				held.prepare(
					sub,
					consumerTerms(sub),
					async () => {},
					new AbortController().signal,
				),
			);

			expect(await settlesWithinATurn(preparing)).toBe(false);
		});

		it("prepares a consumer the predicate leaves out", async () => {
			const audit = ordersSubscription("audit");

			const preparing = held.prepare(
				audit,
				consumerTerms(audit),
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
			closed.state.createTopic(broadcast.topic);

			const closing = await connectedBroker(closed, { clock });
			await closing.topology.createPosition(broadcast, "new");
			const consumer = await closing.prepare(
				broadcast,
				consumerTerms(broadcast),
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

			expect(closed.state.instancePositions(broadcast.topic, 0)).toHaveLength(
				1,
			);
		});
	});

	describe("when failing dials", () => {
		const refused = new Error("connect ECONNREFUSED 127.0.0.1:4222");
		let failing: FakeBroker;

		beforeEach(() => {
			failing = new FakeServer().connect({
				id: INSTANCE,
				clock,
				random: new FakeRandom(),
			});
			failing.failDialsWith(refused);
		});

		it("reads no failed dial before it connects", () => {
			expect(failing.dialFailure).toBeUndefined();
		});

		it("keeps dialling, and reads why the last dial failed, until the signal aborts", async () => {
			const dial = new AbortController();
			const reason = new Error("gave up");
			const connecting = rejectionOf(failing.connect(dial.signal));

			const { dialling, dialFailure } = failing;
			dial.abort(reason);

			expect({ dialling, dialFailure, rejection: await connecting }).toEqual({
				dialling: true,
				dialFailure: refused,
				rejection: reason,
			});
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

		it("opens no dial for a signal that aborted before", async () => {
			const connecting = held.connect(AbortSignal.abort());

			await rejectionOf(connecting);

			expect(held.dialling).toBe(false);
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

	describe("when a caller gives up", () => {
		const reason = new Error("gave up");
		const givenUp = AbortSignal.abort(reason);

		it("rejects a preparation with the signal's reason", async () => {
			const preparing = broker.prepare(
				sub,
				consumerTerms(sub),
				async () => {},
				givenUp,
			);

			expect(await rejectionOf(preparing)).toBe(reason);
		});

		it("rejects a listing with the signal's reason", async () => {
			const listing = broker.parking.list(sub, { limit: 1 }, givenUp);

			expect(await rejectionOf(listing)).toBe(reason);
		});

		it("rejects a held listing with the signal's reason", async () => {
			const giving = new AbortController();
			broker.holdParkingCalls();
			const listing = rejectionOf(
				broker.parking.list(sub, { limit: 1 }, giving.signal),
			);

			giving.abort(reason);

			expect(await listing).toBe(reason);
		});

		it("rejects a held redrive with the signal's reason", async () => {
			const giving = new AbortController();
			broker.holdParkingCalls();
			const redriving = rejectionOf(
				broker.parking.redrive(
					sub,
					{ limit: 1 },
					MOVE_EVERY_FRAME,
					giving.signal,
				),
			);

			giving.abort(reason);

			expect(await redriving).toBe(reason);
		});

		it("removes nothing more once the signal of a held sweep aborts", async () => {
			const giving = new AbortController();
			const release = broker.holdSweeps();
			server.state.createTopic(
				sub.topic,
				Retention.window({ maxAgeMs: 60_000 }),
			);
			await broker.publish(sub.topic, new Uint8Array([1]), eventId);
			const sweeping = broker.retention.sweep({
				...windowSweep(sub.topic, clock.now().getTime() + 1),
				signal: giving.signal,
			});

			giving.abort(reason);
			release();
			await sweeping;

			expect(server.state.topicLength(sub.topic)).toBe(1);
		});
	});

	describe("when its connection is dropped", () => {
		const entry = { kind: "topic", topic: sub.topic } as const;
		const unbounded = new AbortController().signal;
		const declaration = new TopicDeclaration({
			topic: sub.topic,
			owner: "billing",
			retention: Retention.DEFAULT,
		});

		beforeEach(() => broker.dropConnection());

		it.each([
			["the server's time", () => broker.topology.serverTime()],
			[
				"a topic's subscriptions",
				() => broker.topology.listSubscriptions(sub.topic),
			],
			["a position", () => broker.topology.inspectPosition(sub)],
			["a topic", () => broker.topology.inspectTopic(declaration)],
			["a topic's length", () => broker.topology.topicLength(sub.topic)],
			["a record entry", () => broker.topology.readEntry(entry)],
			["a sweep's gaps", () => broker.retention.gaps(sub.topic)],
			["a backlog", () => broker.retention.backlog(sub.topic)],
			[
				"the broadcast positions",
				() => broker.retention.observePositions(sub.topic),
			],
			[
				"the dead letters",
				() => broker.parking.list(sub, { limit: 1 }, unbounded),
			],
		])("refuses a read of %s as disconnected", async (_, read) => {
			expect(await rejectionOf(read())).toEqual(
				anError(TopologyReadRefusedError, { reason: "disconnected" }),
			);
		});

		it.each([
			["a sweep", () => broker.retention.sweep(windowSweep(sub.topic, 60_000))],
			["a loss record", () => broker.retention.recordLoss(sub, "messages")],
			[
				"the removal of a dead instance's position",
				() =>
					broker.retention.deleteInstancePosition({
						subscription: sub,
						instanceId: "gone",
					}),
			],
		])("refuses %s as disconnected", async (_, call) => {
			expect(await rejectionOf(call())).toEqual(
				anError(TopologyReadRefusedError, { reason: "disconnected" }),
			);
		});

		it.each([
			["creates a topic", () => broker.topology.createTopic(declaration)],
			["reconciles a topic", () => broker.topology.reconcileTopic(declaration)],
			["deletes a topic", () => broker.topology.deleteTopic(sub.topic)],
			[
				"creates a position",
				() => broker.topology.createPosition(sub, "retained"),
			],
			["reconciles a position", () => broker.topology.reconcilePosition(sub)],
			["deletes a position", () => broker.topology.deletePosition(sub)],
			[
				"creates a record entry",
				() => broker.topology.createEntry(entry, () => Uint8Array.of(1)),
			],
			[
				"replaces a record entry",
				() =>
					broker.topology.replaceEntry(entry, {
						current: Uint8Array.of(1),
						next: Uint8Array.of(2),
					}),
			],
		])("refuses a write that %s as unavailable", async (_, write) => {
			expect(await rejectionOf(write())).toEqual(
				anError(TopologyWriteRefusedError, { reason: "unavailable" }),
			);
		});
	});

	describe("when holding topology replies", () => {
		let held: FakeBroker;

		beforeEach(async () => {
			held = await connectedBroker(new FakeServer(), { clock });
			held.holdTopologyCalls();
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

		it("rejects a held topology call at its close though the connection dropped and came back", async () => {
			const reading = rejectionOf(held.topology.serverTime());
			const restore = held.dropConnection();
			restore();

			await held.close(new AbortController().signal);

			expect(await reading).toEqual(anError(BrokerClosedError));
		});
	});

	describe("when a test makes topology calls fail", () => {
		const entry = { kind: "topic", topic: sub.topic } as const;

		it.each([
			["the server's time", () => broker.topology.serverTime()],
			["a topic's length", () => broker.topology.topicLength(sub.topic)],
			["a record entry", () => broker.topology.readEntry(entry)],
			["a position", () => broker.topology.inspectPosition(sub)],
			["a topic to delete", () => broker.topology.deleteTopic(sub.topic)],
		])("rejects a call for %s with the seeded error", async (_, call) => {
			const seeded = new Error("LOADING the dataset is loading");
			broker.failTopologyCallsWith(seeded);

			expect(await rejectionOf(call())).toBe(seeded);
		});
	});

	describe("when holding publishes", () => {
		beforeEach(() => broker.holdPublishes());

		afterEach(() => confirmHeld(broker));

		it("records a held publish once it is confirmed", async () => {
			server.state.createTopic(new Topic("a"));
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

		it("resolves a wait for held publishes already held", async () => {
			server.state.createTopic(new Topic("a"));
			server.state.createTopic(new Topic("b"));
			void broker.publish(new Topic("a"), new Uint8Array([1]), eventId);
			void broker.publish(new Topic("b"), new Uint8Array([2]), eventId);

			await broker.publishesHeld(2);

			expect(broker.heldPublishes.map((held) => held.topic.name)).toEqual([
				"a",
				"b",
			]);
		});

		describe("when a held publish fails", () => {
			it("rejects it with that error, recording nothing", async () => {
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
		});
	});
});
