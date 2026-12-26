import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import {
	DeliveryMode,
	Retention,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import {
	MAX_LEASE_MS,
	Subscription,
	TopicDeclaration,
	TopologyStore,
} from "@joaofnds/flume/adapter";
import {
	Declarer,
	DEFAULT_DEDUPLICATION_WINDOW_MS,
	DEFAULT_PARKING_AGE_MS,
	Reconciler,
} from "@joaofnds/flume/adapter/testing";
import { FakeClock } from "@joaofnds/flume/testing";
import {
	AckPolicy,
	DeliverPolicy,
	DiscardPolicy,
	RetentionPolicy,
	StorageType,
} from "@nats-io/jetstream";
import { nanos } from "@nats-io/transport-node";

import { NatsBroker } from "../src/nats-broker";
import { labelPrintSubscription } from "../src/test-support/label-print-subscription";
import { declaration } from "./support/declaration";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { longestNames } from "./support/longest-names";
import { OpenedBrokers } from "./support/opened-brokers";
import { RecordStream } from "./support/record-stream";
import { uniqueTestTopic } from "./support/unique-test-topic";
import { uniqueTopic } from "./support/unique-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();
const HOUR_MS = 60 * 60 * 1000;
const STREAM_CONFIG_REFUSED = 10052;

describe(NatsBroker, () => {
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	let inspector: JetStreamInspector;
	let record: RecordStream;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
		record = new RecordStream(inspector.manager);
	});

	afterAll(() => inspector.close());

	afterEach(() => brokers.close());

	describe("declare", () => {
		it("creates the record stream holding one entry per subject", async () => {
			const topic = uniqueTopic();
			await record.delete();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(await inspector.streamConfig("flume_topology")).toEqual(
				expect.objectContaining({
					subjects: ["flume_topology.>"],
					max_msgs_per_subject: 1,
				}),
			);
		});

		it("creates the topic's parking stream with a duplicate window of four of the longest leases", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(await inspector.streamConfig(`flume__${token}__park`)).toEqual(
				expect.objectContaining({
					subjects: [`flume.p.${token}.>`],
					duplicate_window: nanos(4 * MAX_LEASE_MS),
				}),
			);
		});

		it("creates the topic's redrive stream as a work queue with a duplicate window of four of the longest leases", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(await inspector.streamConfig(`flume__${token}__redrive`)).toEqual(
				expect.objectContaining({
					subjects: [`flume.r.${token}.>`],
					retention: RetentionPolicy.Workqueue,
					duplicate_window: nanos(4 * MAX_LEASE_MS),
				}),
			);
		});

		it.each([
			["record", () => "flume_topology"],
			["topic", (token: string) => `flume__${token}`],
			["parking", (token: string) => `flume__${token}__park`],
			["redrive", (token: string) => `flume__${token}__redrive`],
		])("creates the %s stream without direct reads", async (_, streamOf) => {
			const { topic, token } = uniqueTestTopic();
			await record.delete();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			const config = await inspector.streamConfig(streamOf(token));
			expect(config.allow_direct).toBe(false);
		});

		it("creates the subscription's redrive consumer on its own redrive subject, from the start", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();
			const declared = declaration(topic);

			await new Declarer(broker.topology).declare(declared);

			expect(
				await inspector.consumerConfig({
					stream: `flume__${token}__redrive`,
					consumer: "shipping__label_print",
				}),
			).toEqual(
				expect.objectContaining({
					filter_subject: `flume.r.${token}.shipping.label_print`,
					ack_policy: AckPolicy.Explicit,
					ack_wait: nanos(declared.subscriptions[0].leaseMs),
					deliver_policy: DeliverPolicy.All,
					max_deliver: -1,
					max_ack_pending: -1,
				}),
			);
		});

		it("creates the topic stream with interest retention on its subject", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(await inspector.streamConfig(`flume__${token}`)).toEqual(
				expect.objectContaining({
					subjects: [`flume.t.${token}`],
					retention: RetentionPolicy.Interest,
				}),
			);
		});

		it("creates a window topic's stream with limits retention and no age", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(
				declaration(topic, "shipping", Retention.window({ maxAgeMs: HOUR_MS })),
			);

			expect(await inspector.streamConfig(`flume__${token}`)).toEqual(
				expect.objectContaining({
					retention: RetentionPolicy.Limits,
					max_age: 0,
				}),
			);
		});

		it("creates a topic's stream with its deduplication window as the duplicate window", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare({
				topics: [
					new TopicDeclaration({
						topic,
						owner: "billing",
						retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
						deduplicationWindowMs: 300_000,
					}),
				],
				subscriptions: [],
			});

			const config = await inspector.streamConfig(`flume__${token}`);
			expect(config.duplicate_window).toBe(nanos(300_000));
		});

		it("creates the competing consumer at new messages with the lease as its ack wait and no cap on unacknowledged deliveries", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				await inspector.consumerConfig({
					stream: `flume__${token}`,
					consumer: "shipping__label_print",
				}),
			).toEqual(
				expect.objectContaining({
					ack_policy: AckPolicy.Explicit,
					ack_wait: nanos(30_000),
					deliver_policy: DeliverPolicy.New,
					max_deliver: -1,
					max_ack_pending: -1,
				}),
			);
		});

		it("creates a retained start's consumer at the oldest message", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();
			const { topics, subscriptions } = declaration(
				topic,
				"shipping",
				Retention.window({ maxAgeMs: HOUR_MS }),
			);
			await broker.topology.createTopic(topics[0]);

			await broker.topology.createPosition(subscriptions[0], "retained");

			expect(
				await inspector.consumerConfig({
					stream: `flume__${token}`,
					consumer: "shipping__label_print",
				}),
			).toEqual(expect.objectContaining({ deliver_policy: DeliverPolicy.All }));
		});

		it("creates every consumer with explicit acknowledgement, whatever its start", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();
			const window = Retention.window({ maxAgeMs: HOUR_MS });
			const { topics, subscriptions } = declaration(topic, "shipping", window);
			const [billing] = declaration(topic, "billing", window).subscriptions;
			await broker.topology.createTopic(topics[0]);

			await broker.topology.createPosition(subscriptions[0], "new");
			await broker.topology.createPosition(billing, "retained");

			const consumers = await inspector.consumers(`flume__${token}`);

			expect(
				consumers.map(({ name, config }) => [name, config.ack_policy]).sort(),
			).toEqual([
				["billing__label_print", AckPolicy.Explicit],
				["shipping__label_print", AckPolicy.Explicit],
			]);
		});

		it("writes each record entry with its owner, its state and the settings declared", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			const topicEntry = await record.entry(`flume_topology.topic.${token}`);
			const subscriptionEntry = await record.entry(
				`flume_topology.sub.${token}.shipping.label_print`,
			);

			expect([topicEntry.value, subscriptionEntry.value]).toEqual([
				{
					version: 1,
					owner: "billing",
					declaredAt: expect.any(Number),
					state: "active",
					settings: {
						strategy: "untilAcknowledged",
						maxAgeMs: HOUR_MS,
						deduplicationWindowMs: DEFAULT_DEDUPLICATION_WINDOW_MS,
					},
				},
				{
					version: 1,
					owner: "shipping",
					declaredAt: expect.any(Number),
					state: "active",
					settings: {
						delivery: "competing",
						leaseMs: 30_000,
						maxAttempts: 3,
						parkingAgeMs: DEFAULT_PARKING_AGE_MS,
					},
				},
			]);
		});

		it.each([
			["topic", (token: string) => `flume_topology.topic.${token}`],
			[
				"subscription",
				(token: string) => `flume_topology.sub.${token}.shipping.label_print`,
			],
		])(
			"writes a %s's record entry at the server time of the first declaration",
			async (_, subjectOf) => {
				const { topic, token } = uniqueTestTopic();
				const broker = await brokers.connect({ clock: new FakeClock() });
				await new Declarer(broker.topology).declare(declaration(uniqueTopic()));
				const before = await record.serverTimeMs();

				await new Declarer(broker.topology).declare(declaration(topic));

				const after = await record.serverTimeMs();
				const entry = await record.entry(subjectOf(token));

				expect(entry.value.declaredAt).toBeWithin(before, after + 1);
			},
		);

		it("keeps the entries a later declaration finds", async () => {
			const { topic, token } = uniqueTestTopic();
			const first = await brokers.connect();
			await new Declarer(first.topology).declare(declaration(topic));
			const firstEntry = await record.entry(`flume_topology.topic.${token}`);
			const second = await brokers.connect();

			await new Declarer(second.topology).declare(declaration(topic));

			expect(await record.entry(`flume_topology.topic.${token}`)).toEqual(
				firstEntry,
			);
		});

		describe("when another writer created the record stream with other settings", () => {
			beforeEach(async () => {
				await record.delete();
				await inspector.manager.streams.add({
					name: "flume_topology",
					subjects: ["flume_topology.>"],
					max_msgs_per_subject: 1,
					discard: DiscardPolicy.New,
					num_replicas: 1,
					allow_direct: true,
					description: "created by another writer",
				});
			});

			afterEach(() => record.delete());

			it("reads the server time from it and leaves it as it is", async () => {
				const broker = await brokers.connect();

				const time = await broker.topology.serverTime();

				const config = await inspector.streamConfig("flume_topology");
				expect({
					time: Number.isSafeInteger(time),
					description: config.description,
				}).toEqual({ time: true, description: "created by another writer" });
			});
		});

		describe("when every name is as long as its limit allows", () => {
			it("creates the topic's streams on the file store, the longest a redrive stream of 144 characters", async () => {
				const { topic, token, subscription } = longestNames();
				const broker = await brokers.connect();

				await new Declarer(broker.topology).declare({
					topics: declaration(topic).topics,
					subscriptions: [subscription],
				});

				const configs = await Promise.all(
					["", "__park", "__redrive"].map((suffix) =>
						inspector.streamConfig(`flume__${token}${suffix}`),
					),
				);

				expect(
					configs.map(({ name, storage }) => ({
						length: name.length,
						storage,
					})),
				).toEqual([
					{ length: 135, storage: StorageType.File },
					{ length: 141, storage: StorageType.File },
					{ length: 144, storage: StorageType.File },
				]);
			});

			it("creates the subscription's 130-character consumer on its topic and redrive streams", async () => {
				const { topic, token, subscription } = longestNames();
				const broker = await brokers.connect();

				await new Declarer(broker.topology).declare({
					topics: declaration(topic).topics,
					subscriptions: [subscription],
				});

				const consumers = await Promise.all(
					["", "__redrive"].map((suffix) =>
						inspector.consumers(`flume__${token}${suffix}`),
					),
				);

				expect(
					consumers.map((ofStream) => ofStream.map(({ name }) => name.length)),
				).toEqual([[130], [130]]);
			});

			it("creates the 151-character broadcast consumer of one instance", async () => {
				const { topic, token, subscription } = longestNames(
					DeliveryMode.Broadcast,
				);
				const broker = await brokers.connect();
				await broker.topology.createTopic(declaration(topic).topics[0]);

				await broker.topology.createPosition(subscription, "new");

				const consumers = await inspector.consumers(`flume__${token}`);

				expect(consumers.map((consumer) => consumer.name.length)).toEqual([
					151,
				]);
			});
		});

		describe("when another writer created it first with other settings", () => {
			it("counts the topic stream as created", async () => {
				const { topic, token } = uniqueTestTopic();
				const declared = declaration(topic);
				const broker = await brokers.connect();
				await inspector.manager.streams.add({
					name: `flume__${token}`,
					subjects: [`flume.t.${token}`],
					retention: RetentionPolicy.Limits,
				});

				await broker.topology.createTopic(declared.topics[0]);

				expect(await inspector.streamConfig(`flume__${token}`)).toEqual(
					expect.objectContaining({ retention: RetentionPolicy.Limits }),
				);
			});

			it("counts the position as created", async () => {
				const { topic, token } = uniqueTestTopic();
				const { topics, subscriptions } = declaration(topic);
				const broker = await brokers.connect();
				await broker.topology.createTopic(topics[0]);
				await inspector.manager.consumers.add(`flume__${token}`, {
					durable_name: "shipping__label_print",
					ack_policy: AckPolicy.Explicit,
					ack_wait: nanos(5_000),
				});

				const position = await broker.topology.createPosition(
					subscriptions[0],
					"new",
				);

				const config = await inspector.consumerConfig({
					stream: `flume__${token}`,
					consumer: "shipping__label_print",
				});

				expect({ leaseMs: position.leaseMs, held: config.ack_wait }).toEqual({
					leaseMs: 5_000,
					held: nanos(5_000),
				});
			});
		});
	});

	describe("reconcile", () => {
		it("sets the deduplication window as the duplicate window of the topic's stream", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();
			const declarer = new Declarer(broker.topology);
			await declarer.declare(declaration(topic));

			await new Reconciler(broker.topology, declarer).reconcile({
				topics: [
					new TopicDeclaration({
						topic,
						owner: "billing",
						retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
						deduplicationWindowMs: 300_000,
					}),
				],
				subscriptions: [],
			});

			const config = await inspector.streamConfig(`flume__${token}`);
			expect(config.duplicate_window).toBe(nanos(300_000));
		});

		it("sets the lease as the ack wait of the subscription's consumers on the topic's and the redrive stream", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();
			const declared = declaration(topic);
			const declarer = new Declarer(broker.topology);
			await declarer.declare(declared);

			await new Reconciler(broker.topology, declarer).reconcile({
				topics: declared.topics,
				subscriptions: [labelPrintSubscription({ topic, leaseMs: 60_000 })],
			});

			const consumers = await Promise.all(
				[`flume__${token}`, `flume__${token}__redrive`].map((stream) =>
					inspector.consumerConfig({
						stream,
						consumer: "shipping__label_print",
					}),
				),
			);

			expect(consumers.map(({ ack_wait }) => ack_wait)).toEqual([
				nanos(60_000),
				nanos(60_000),
			]);
		});

		it("lifts a redelivery limit set outside flume", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();
			const { topics, subscriptions } = declaration(topic);
			await new Declarer(broker.topology).declare({ topics, subscriptions });
			const consumer = {
				stream: `flume__${token}`,
				consumer: "shipping__label_print",
			};
			await inspector.manager.consumers.update(
				consumer.stream,
				consumer.consumer,
				{ max_deliver: 3 },
			);

			await broker.topology.reconcilePosition(subscriptions[0]);

			const config = await inspector.consumerConfig(consumer);
			expect(config.max_deliver).toBe(-1);
		});

		describe("when a subscription's parked events are held in memory", () => {
			it("refuses it, since the server cannot move them to disk", async () => {
				const { topic, token } = uniqueTestTopic();
				const broker = await brokers.connect();
				const { topics, subscriptions } = declaration(topic);
				await inspector.manager.streams.add({
					name: `flume__${token}__park`,
					subjects: [`flume.p.${token}.>`],
					storage: StorageType.Memory,
				});
				await new Declarer(broker.topology).declare({ topics, subscriptions });

				const refusal = await rejectionOf(
					broker.topology.reconcilePosition(subscriptions[0]),
				);

				expect(refusal).toEqual(
					expect.objectContaining({ code: STREAM_CONFIG_REFUSED }),
				);
			});
		});
	});

	describe("when a topic's parking stream was deleted outside flume", () => {
		let token: string;
		let store: TopologyStore;
		let sub: Subscription;

		beforeEach(async () => {
			const test = uniqueTestTopic();
			const declared = declaration(test.topic);
			const broker = await brokers.connect();

			token = test.token;
			store = broker.topology;
			[sub] = declared.subscriptions;
			await new Declarer(store).declare(declared);
			await inspector.manager.streams.delete(`flume__${token}__park`);
		});

		it("finds the position absent with its parking lost", async () => {
			const position = await store.inspectPosition(sub);

			expect(position).toEqual({ kind: "absent", lost: ["parking"] });
		});

		it("creates the parking stream again and keeps what the consumer has to deliver", async () => {
			await inspector.client.publish(`flume.t.${token}`, new Uint8Array([1]));

			await store.createPosition(sub, "new");

			const parking = await inspector.streamConfig(`flume__${token}__park`);
			const position = await inspector.manager.consumers.info(
				`flume__${token}`,
				"shipping__label_print",
			);
			expect([parking.subjects, position.num_pending]).toEqual([
				[`flume.p.${token}.>`],
				1,
			]);
		});

		describe("when its consumer went too", () => {
			it("finds both its messages and its parking lost", async () => {
				await inspector.manager.consumers.delete(
					`flume__${token}`,
					"shipping__label_print",
				);

				const position = await store.inspectPosition(sub);

				expect(position).toEqual({
					kind: "absent",
					lost: ["messages", "parking"],
				});
			});
		});
	});

	describe("when a subscription's redrive route lost a part outside flume", () => {
		let token: string;
		let store: TopologyStore;
		let sub: Subscription;

		beforeEach(async () => {
			const test = uniqueTestTopic();
			const declared = declaration(test.topic);
			const broker = await brokers.connect();

			token = test.token;
			store = broker.topology;
			[sub] = declared.subscriptions;
			await new Declarer(store).declare(declared);
		});

		describe("when its consumer was deleted", () => {
			beforeEach(() =>
				inspector.manager.consumers.delete(
					`flume__${token}__redrive`,
					"shipping__label_print",
				),
			);

			it("finds the position absent", async () => {
				const position = await store.inspectPosition(sub);

				expect(position).toEqual({ kind: "absent", lost: ["messages"] });
			});

			it("creates the consumer again with what the route held while it was missing", async () => {
				await inspector.client.publish(
					`flume.r.${token}.shipping.label_print`,
					new Uint8Array([1]),
				);

				await store.createPosition(sub, "new");

				const info = await inspector.manager.consumers.info(
					`flume__${token}__redrive`,
					"shipping__label_print",
				);

				expect(info.num_pending).toBe(1);
			});
		});

		describe("when its stream was deleted", () => {
			it("finds the position absent", async () => {
				await inspector.manager.streams.delete(`flume__${token}__redrive`);

				const position = await store.inspectPosition(sub);

				expect(position).toEqual({ kind: "absent", lost: ["messages"] });
			});
		});
	});
});
