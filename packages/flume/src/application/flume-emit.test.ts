import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	Flume,
	InvalidEventIdError,
	InvalidNameError,
	PublishRefusedError,
	PublishRejectedError,
	Retention,
	Topic,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { corruptEntry } from "../test-support/corrupt-entry";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { publishedEnvelope } from "../test-support/published-envelope";
import { rejectionOf } from "../test-support/rejection-of";
import { retireTopic } from "../test-support/retire-topic";
import { rewrittenEntry } from "../test-support/rewritten-entry";
import { topicAddress } from "../test-support/topic-address";
import { utf8Bytes } from "../test-support/utf8-bytes";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";
import { LENGTH_READ_PERIOD_MS } from "./topic-capacity";

describe(Flume, () => {
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		clock = new FakeClock();
		deployment = new Deployment(server, clock);
		flume = deployment.instance();
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("an emitted event's id", () => {
		it("hands the caller's id to the handler with the producing namespace", async () => {
			const handler = new RecordingHandler();
			flume.topic("orders");
			flume.on({ topic: "orders", subscription: "charge" }, handler);
			await flume.start();

			await flume.emit("orders", "one", { id: "order-42" });
			await broker.idle();

			expect(handler.events).toMatchObject([
				{ id: "order-42", producer: "billing" },
			]);
		});

		it.each([
			["one character", "a"],
			["128 characters", "a".repeat(128)],
			["the lowest and highest printable characters", "!~"],
		])("publishes an id of %s as given", async (_, id) => {
			flume.topic("orders");
			await flume.start();

			await flume.emit("orders", "one", { id });

			expect(publishedEnvelope(broker).id.value).toBe(id);
		});

		it("publishes an already encoded payload under the caller's id", async () => {
			flume.topic("orders");
			await flume.start();

			await flume.emitEncoded("orders", utf8Bytes('"one"'), { id: "order-42" });

			expect(publishedEnvelope(broker).id.value).toBe("order-42");
		});

		it.each([
			["an emit", () => flume.emit("orders", "one", { id: "order-42" })],
			[
				"an emit of an encoded payload",
				() =>
					flume.emitEncoded("orders", utf8Bytes('"one"'), { id: "order-42" }),
			],
		])("comes back from %s", async (_, emit) => {
			flume.topic("orders");
			await flume.start();

			expect(await emit()).toBe("order-42");
		});

		describe("when the id is invalid", () => {
			it.each([
				["that is empty", ""],
				["of 129 characters", "a".repeat(129)],
				["holding a space", "order 42"],
				["holding a character above 0x7E", "order-é"],
				["holding DEL", "order-\u007f"],
			])("refuses an id %s before sending it", async (_, id) => {
				await flume.start();

				const emitted = flume.emit("orders", "one", { id });

				expect(await rejectionOf(emitted)).toEqual(
					expect.objectContaining({ constructor: InvalidEventIdError, id }),
				);
				expect(broker.published).toHaveLength(0);
			});
		});

		describe("when the caller passes none", () => {
			it("hands an assigned id to the handler", async () => {
				const handler = new RecordingHandler();
				flume.topic("orders");
				flume.on({ topic: "orders", subscription: "charge" }, handler);
				await flume.start();

				await flume.emit("orders", "one");
				await broker.idle();

				expect(handler.events).toMatchObject([{ id: "fake-id-1" }]);
			});

			it("hands the assigned id back", async () => {
				flume.topic("orders");
				await flume.start();

				expect(await flume.emit("orders", "one")).toBe("fake-id-1");
			});
		});
	});

	describe("emit", () => {
		it("publishes to a topic it declared without reading the topic's entry", async () => {
			flume.topic("orders");
			await flume.start();
			broker.failTopologyCallsWith(new Error("control connection reset"));

			await flume.emit("orders", "one");

			expect(broker.publishedTo("orders")).toHaveLength(1);
		});

		describe("to a topic another namespace has declared", () => {
			beforeEach(() => deployment.startedOwnerOf("orders"));

			it("publishes the event", async () => {
				await flume.start();

				await flume.emit("orders", "one");

				expect(broker.publishedTo("orders")).toHaveLength(1);
			});

			it("keeps publishing without reading the topic's entry again", async () => {
				await flume.start();
				await flume.emit("orders", "one");
				broker.failTopologyCallsWith(new Error("control connection reset"));

				await flume.emit("orders", "two");

				expect(broker.publishedTo("orders")).toHaveLength(2);
			});
		});

		describe("to a topic no namespace has declared", () => {
			it("rejects the event as not declared without publishing it", async () => {
				await flume.start();

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "not-declared" }),
				);
				expect(broker.published).toHaveLength(0);
			});

			it("rejects the next emit while the topic stays undeclared", async () => {
				await flume.start();
				await rejectionOf(flume.emit("orders", "one"));

				const emitted = flume.emit("orders", "two");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "not-declared" }),
				);
			});

			it("reads the topic's entry again on the next emit", async () => {
				await flume.start();
				await rejectionOf(flume.emit("orders", "one"));
				await deployment.startedOwnerOf("orders");

				await flume.emit("orders", "two");

				expect(broker.publishedTo("orders")).toHaveLength(1);
			});
		});

		describe("to a topic whose entry is retired", () => {
			beforeEach(() => deployment.startedOwnerOf("orders"));

			it("rejects the event as retired without publishing it", async () => {
				retireTopic(server, "orders");
				await flume.start();

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "retired" }),
				);
				expect(broker.published).toHaveLength(0);
			});

			it("rejects the event as retired once a re-read finds the topic retired while the server refuses to delete its stream", async () => {
				server.state.failTopicDeletesWith(
					new TopologyWriteRefusedError("permission"),
				);
				await flume.start();
				await flume.emit("orders", "one");
				retireTopic(server, "orders");
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				const emitted = flume.emit("orders", "two");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "retired" }),
				);
				expect(broker.published).toHaveLength(1);
			});

			it("rejects the event as retired once the retire deletes a stream it published to", async () => {
				await flume.start();
				await flume.emit("orders", "one");
				retireTopic(server, "orders");
				server.state.deleteTopic(new Topic("orders"));

				const emitted = flume.emit("orders", "two");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "retired" }),
				);
			});

			describe("when it declared the topic too", () => {
				it("rejects the event as retired", async () => {
					retireTopic(server, "orders");
					flume.topic("orders");
					await flume.start();

					const emitted = flume.emit("orders", "one");

					expect(await rejectionOf(emitted)).toEqual(
						anError(PublishRejectedError, { reason: "retired" }),
					);
					expect(broker.published).toHaveLength(0);
				});
			});
		});

		describe("to a topic whose stream is gone and whose entry cannot be read", () => {
			it("rejects the event as lost", async () => {
				await deployment.startedOwnerOf("orders");
				await flume.start();
				await flume.emit("orders", "one");
				server.state.deleteTopic(new Topic("orders"));
				broker.failTopologyCallsWith(new Error("control connection reset"));

				const emitted = flume.emit("orders", "two");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "lost" }),
				);
			});
		});

		describe("to a topic whose entry is not a record entry", () => {
			it("rejects the event as an invalid record without publishing it", async () => {
				await deployment.startedOwnerOf("orders");
				corruptEntry(server, topicAddress("orders"));
				await flume.start();

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "invalid-record" }),
				);
				expect(broker.published).toHaveLength(0);
			});
		});

		describe("to a topic whose entry it cannot act on", () => {
			it.each([
				[
					"holds a value outside its bounds",
					{ settings: { maxAgeMs: 1 } },
					"invalid-record",
				],
				[
					"is of a version it does not support",
					{ version: 2 },
					"unsupported-record-version",
				],
			] as const)(
				"rejects the event without publishing it, since the entry %s",
				async (_, change, reason) => {
					await deployment.startedOwnerOf("orders");
					rewrittenEntry(server, topicAddress("orders"), change);
					await flume.start();

					const emitted = flume.emit("orders", "one");

					expect(await rejectionOf(emitted)).toEqual(
						anError(PublishRejectedError, { reason }),
					);
					expect(broker.published).toHaveLength(0);
				},
			);

			it("rejects an emit to a topic it declared whose entry it cannot act on", async () => {
				await deployment.startedOwnerOf("orders");
				rewrittenEntry(server, topicAddress("orders"), { version: 2 });
				flume.topic("orders");
				await flume.start();

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, {
						reason: "unsupported-record-version",
					}),
				);
			});
		});

		describe("when the topic's entry cannot be read", () => {
			it("refuses the event as record-unavailable, keeping the read's error, without publishing it", async () => {
				const reset = new Error("control connection reset");
				await flume.start();
				broker.failTopologyCallsWith(reset);

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRefusedError, {
						reason: "record-unavailable",
						cause: reset,
					}),
				);
				expect(broker.published).toHaveLength(0);
			});
		});

		describe("when the broker refuses to read the topic's entry for a cause that clears by itself", () => {
			it("refuses the event as record-unavailable, keeping the broker's error, without publishing it", async () => {
				const loading = new Error("LOADING the dataset in memory");
				await flume.start();
				broker.failTopologyCallsWith(
					new TopologyReadRefusedError("unavailable", loading),
				);

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRefusedError, {
						reason: "record-unavailable",
						cause: loading,
					}),
				);
				expect(broker.published).toHaveLength(0);
			});
		});

		describe("when the broker refuses this instance permission to read the topic's entry", () => {
			it("rejects the event as permission, keeping the broker's error, without publishing it", async () => {
				const denial = new Error(
					"NOPERM no permissions to run the 'get' command",
				);
				await flume.start();
				broker.failTopologyCallsWith(
					new TopologyReadRefusedError("permission", denial),
				);

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, {
						reason: "permission",
						cause: denial,
					}),
				);
				expect(broker.published).toHaveLength(0);
			});
		});

		describe("when the broker's connection is down", () => {
			it("refuses an event to a topic it has not declared as disconnected without publishing it", async () => {
				await flume.start();
				broker.dropConnection();

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRefusedError, { reason: "disconnected" }),
				);
				expect(broker.published).toHaveLength(0);
			});
		});

		describe("when the broker cannot cap a topic's entries", () => {
			const limited = Retention.window({ maxAgeMs: 3_600_000, maxEntries: 1 });
			let uncapped: FakeServer;
			let onUncapped: Deployment;

			beforeEach(() => {
				uncapped = new FakeServer({ capsTopicEntries: false });
				onUncapped = new Deployment(uncapped, clock);
			});

			afterEach(() => onUncapped.stop());

			it("refuses an emit as full to its topic holding maxEntries messages", async () => {
				const owner = onUncapped.instance({ namespace: "billing" });
				owner.topic("orders", { retention: limited });
				await owner.start();
				await owner.emit("orders", "one");
				clock.advance(LENGTH_READ_PERIOD_MS);

				const refusal = await rejectionOf(owner.emit("orders", "two"));

				expect(refusal).toEqual(
					anError(PublishRefusedError, { reason: "full" }),
				);
			});

			it("refuses an emit as full to another namespace's topic holding maxEntries messages", async () => {
				const owner = onUncapped.instance({ namespace: "orders" });
				owner.topic("orders", { retention: limited });
				await owner.start();
				await owner.emit("orders", "one");
				const producer = onUncapped.instance({ namespace: "billing" });
				await producer.start();

				const refusal = await rejectionOf(producer.emit("orders", "two"));

				expect(refusal).toEqual(
					anError(PublishRefusedError, { reason: "full" }),
				);
			});

			it("takes the maxEntries a reconcile records from the next re-read", async () => {
				const owner = onUncapped.instance({ namespace: "billing" });
				owner.topic("orders", { retention: limited });
				await owner.start();
				await owner.emit("orders", "one");
				const reconciler = onUncapped.instance({ namespace: "billing" });
				reconciler.topic("orders", {
					retention: Retention.window({ maxAgeMs: 3_600_000 }),
				});
				await reconciler.declare({ reconcile: true });
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				const emitted = owner.emit("orders", "two", { id: "order-2" });

				expect(await emitted).toBe("order-2");
			});

			it("governs a topic declared again after its retire by the new maxEntries", async () => {
				const owner = onUncapped.instance({ namespace: "orders" });
				owner.topic("orders", {
					retention: Retention.window({ maxAgeMs: 3_600_000, maxEntries: 2 }),
				});
				await owner.start();
				const producer = onUncapped.instance({ namespace: "billing" });
				await producer.start();
				await producer.emit("orders", "one");
				retireTopic(uncapped, "orders");
				uncapped.state.deleteTopic(new Topic("orders"));
				await rejectionOf(producer.emit("orders", "two"));
				const successor = onUncapped.instance({ namespace: "orders" });
				successor.topic("orders", {
					retention: Retention.window({ maxAgeMs: 3_600_000, maxEntries: 1 }),
				});
				await successor.declare({ recreate: [{ topic: "orders" }] });
				await producer.emit("orders", "three");
				clock.advance(LENGTH_READ_PERIOD_MS);

				const refusal = await rejectionOf(producer.emit("orders", "four"));

				expect(refusal).toEqual(
					anError(PublishRefusedError, { reason: "full" }),
				);
			});

			it("takes the maxEntries a reconcile records from the next re-read on an instance that only emits to the topic", async () => {
				const owner = onUncapped.instance({ namespace: "orders" });
				owner.topic("orders", { retention: limited });
				await owner.start();
				await owner.emit("orders", "one");
				const producer = onUncapped.instance({ namespace: "billing" });
				await producer.start();
				await rejectionOf(producer.emit("orders", "two"));
				const reconciler = onUncapped.instance({ namespace: "orders" });
				reconciler.topic("orders", {
					retention: Retention.window({ maxAgeMs: 3_600_000 }),
				});
				await reconciler.declare({ reconcile: true });
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				const emitted = producer.emit("orders", "three", { id: "order-3" });

				expect(await emitted).toBe("order-3");
			});
		});

		describe("when the topic's name is ill-formed", () => {
			it.each(["*", ">", "orders:dead:billing", "Orders"])(
				"refuses %s",
				async (topic) => {
					await flume.start();

					const emitted = flume.emit(topic, "payload");

					expect(await rejectionOf(emitted)).toEqual(
						anError(InvalidNameError, { kind: "topic", value: topic }),
					);
					expect(broker.published).toHaveLength(0);
				},
			);
		});
	});
});
