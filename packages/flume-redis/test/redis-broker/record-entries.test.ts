import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import {
	SystemClock,
	SystemRandom,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import {
	cutOff,
	disposeInTurn,
	FaultProxy,
	pollUntil,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { RecordingHandler } from "@joaofnds/flume/testing";

import { RedisBroker } from "../../src/redis-broker";
import { brokerUrl } from "../broker-url";
import { BillingInstances } from "../support/billing-instances";
import { errorReply } from "../support/error-reply";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { publishEach } from "../support/publish-each";
import { uniqueTopic } from "../support/unique-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	const instances = new BillingInstances();

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => disposeInTurn(instances, brokers));

	afterAll(() => server.disconnect());

	describe("entry read", () => {
		it("refuses as disconnected while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await brokers.connect({ url: proxy.url });
			await cutOff(proxy, () => broker.connected, systemClock);

			const refusal = await rejectionOf(
				broker.topology.readEntry({ kind: "topic", topic: uniqueTopic() }),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
				}),
			);
		});

		describe("when its user may not read the entry", () => {
			it("refuses as permission, keeping the server's error", async () => {
				await using user = await server.userWithout("get");
				const broker = await brokers.connect({ url: user.url });

				const refusal = await rejectionOf(
					broker.topology.readEntry({ kind: "topic", topic: uniqueTopic() }),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: TopologyReadRefusedError,
						reason: "permission",
						cause: errorReply("NOPERM"),
					}),
				);
			});
		});
	});

	describe("when its connection breaks before the server answers", () => {
		it("refuses an entry read as disconnected", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await brokers.connect({ url: proxy.url });
			const asked = proxy.stallOn("GET");
			const refusal = rejectionOf(
				broker.topology.readEntry({ kind: "topic", topic: uniqueTopic() }),
			);
			await asked;

			proxy.sever();

			expect(await refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
				}),
			);
		});

		it("refuses an entry's creation as unavailable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await brokers.connect({ url: proxy.url });
			const asked = proxy.stallOn("SET");
			const refusal = rejectionOf(
				broker.topology.createEntry(
					{ kind: "topic", topic: uniqueTopic() },
					() => Buffer.from("entry"),
				),
			);
			await asked;

			proxy.sever();

			expect(await refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason: "unavailable",
				}),
			);
		});

		it("refuses an entry's replacement as unavailable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await brokers.connect({ url: proxy.url });
			const entry = { kind: "topic", topic: uniqueTopic() } as const;
			const current = Buffer.from("current");
			await broker.topology.createEntry(entry, () => current);
			const asked = proxy.stallOn("EXEC");
			const refusal = rejectionOf(
				broker.topology.replaceEntry(entry, {
					current,
					next: Buffer.from("next"),
				}),
			);
			await asked;

			proxy.sever();

			expect(await refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason: "unavailable",
				}),
			);
		});
	});

	describe("topic length", () => {
		it("reads how many entries the topic's stream holds", async () => {
			const { topic, broker } = await brokers.declare();
			await publishEach(broker, topic, ["e-1", "e-2"]);

			const length = await broker.topology.topicLength(topic);

			expect(length).toBe(2);
		});

		describe("when its user may not read the stream's length", () => {
			it("refuses as permission, keeping the server's error", async () => {
				await using user = await server.userWithout("xlen");
				const broker = await brokers.connect({ url: user.url });

				const refusal = await rejectionOf(
					broker.topology.topicLength(uniqueTopic()),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: TopologyReadRefusedError,
						reason: "permission",
						cause: errorReply("NOPERM"),
					}),
				);
			});
		});

		describe("when the server is unreachable", () => {
			it("refuses as disconnected", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const broker = await brokers.connect({ url: proxy.url });
				await cutOff(proxy, () => broker.connected, systemClock);

				const refusal = await rejectionOf(
					broker.topology.topicLength(uniqueTopic()),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: TopologyReadRefusedError,
						reason: "disconnected",
					}),
				);
			});
		});
	});

	describe("when a record entry key holds another type", () => {
		it("ends only that entry's subscription with reason invalid-record and leaves the key", async () => {
			const topic = uniqueTopic();
			const flume = instances.open();
			flume.topic(topic.name);
			flume.on(
				{ topic: topic.name, subscription: "charge" },
				new RecordingHandler(),
			);
			flume.on(
				{ topic: topic.name, subscription: "refund" },
				new RecordingHandler(),
			);
			const key = `flume:{${topic.name}}:sub:billing:charge`;
			await server.client.hSet(key, "f", "v");

			await flume.start();

			await pollUntil(
				"the other subscription runs",
				() =>
					flume
						.status()
						.subscriptions.some(
							({ subscription, state }) =>
								subscription === "refund" && state.status === "running",
						),
				5_000,
				systemClock,
			);

			expect({
				subscriptions: flume.status().subscriptions,
				key: await server.client.type(key),
			}).toEqual({
				subscriptions: [
					expect.objectContaining({
						subscription: "charge",
						state: expect.objectContaining({
							status: "terminal",
							reason: "invalid-record",
						}),
					}),
					expect.objectContaining({
						subscription: "refund",
						state: { status: "running" },
					}),
				],
				key: "hash",
			});
		});
	});

	describe("when two instances create one entry at once", () => {
		it("gives both the entry the record then holds", async () => {
			const one = await brokers.connect();
			const other = await brokers.connect();
			const stores = [one.topology, other.topology];
			const entry = { kind: "topic", topic: uniqueTopic() } as const;

			const [first, second] = await Promise.all(
				stores.map((store, writer) =>
					store.createEntry(entry, () => Buffer.from([writer])),
				),
			);

			const held = await stores[0].readEntry(entry);

			expect(held).toEqual({ kind: "present", bytes: first });
			expect(second).toEqual(first);
		});
	});

	describe("when two compare-and-sets replace one entry at once", () => {
		it("lets only one of them replace it", async () => {
			const one = await brokers.connect();
			const other = await brokers.connect();
			const entry = { kind: "topic", topic: uniqueTopic() } as const;
			const [current, first, second] = ["current", "first", "second"].map(
				(text) => new TextEncoder().encode(text),
			);
			await one.topology.createEntry(entry, () => current);

			const replaced = await Promise.all([
				one.topology.replaceEntry(entry, { current, next: first }),
				other.topology.replaceEntry(entry, { current, next: second }),
			]);

			expect(replaced.filter(Boolean)).toHaveLength(1);
		});
	});

	describe("when a compare-and-set cannot read the entry it replaces", () => {
		it("leaves no watch behind to abort the next compare-and-set", async () => {
			const broker = await brokers.connect();
			const unreadable = uniqueTopic();
			const other = uniqueTopic();
			const [one, two] = ["one", "two"].map((text) =>
				new TextEncoder().encode(text),
			);
			await server.client.hSet(`flume:{${unreadable.name}}:topic`, "f", "v");
			await rejectionOf(
				broker.topology.replaceEntry(
					{ kind: "topic", topic: unreadable },
					{ current: one, next: two },
				),
			);
			await broker.topology.createEntry(
				{ kind: "topic", topic: other },
				() => one,
			);
			await server.client.del(`flume:{${unreadable.name}}:topic`);

			const replaced = await broker.topology.replaceEntry(
				{ kind: "topic", topic: other },
				{ current: one, next: two },
			);

			expect(replaced).toBe(true);
		});
	});
});
