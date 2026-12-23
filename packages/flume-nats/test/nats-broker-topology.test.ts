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
	Broker,
	DeliveryMode,
	SystemClock,
	SystemRandom,
	Topic,
	TopologyLostError,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import { Declarer, Retirer } from "@joaofnds/flume/testing";
import { cutOff, FaultProxy, rejectionOf } from "@joaofnds/flume-test-support";
import {
	AckPolicy,
	DeliverPolicy,
	DiscardPolicy,
	JetStreamApiError,
	RetentionPolicy,
	StorageType,
} from "@nats-io/jetstream";
import { nanos } from "@nats-io/transport-node";
import { NatsBroker } from "../src/nats-broker";
import {
	gapRecordSubject,
	lossRecordSubject,
	TOPOLOGY_STREAM,
} from "../src/nats-names";
import { labelPrintSubscription } from "../src/test-support/label-print-subscription";
import { brokerUrl } from "./broker-url";
import { asUser } from "./support/as-user";
import { declaration } from "./support/declaration";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { labelPrintOf } from "./support/label-print-of";
import { labelPrintStreams } from "./support/label-print-streams";
import { OpenedBrokers } from "./support/opened-brokers";
import { OpenedFlumes } from "./support/opened-flumes";
import { RecordStream } from "./support/record-stream";
import { SubscriptionStreams } from "./support/subscription-streams";
import { uniqueTestTopic } from "./support/unique-test-topic";

const random = new SystemRandom();
const REPLICAS_NOT_SUPPORTED = 10074;
const HOUR_MS = 60 * 60 * 1000;
const systemClock = new SystemClock();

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

	describe("when nothing is declared on the server", () => {
		beforeEach(() => record.delete());

		it("creates no record stream on a start that verifies", async () => {
			await using flumes = new OpenedFlumes();
			const { topic } = uniqueTestTopic();
			const flume = flumes.open();
			flume.topic(topic.name);

			await flume.start({ declare: "verify" });

			expect(await inspector.streamNames()).not.toContain(TOPOLOGY_STREAM);
		});

		it("rejects a read of the server's time as lost topology", async () => {
			const broker = await brokers.connect();

			expect(await rejectionOf(broker.topology.serverTime())).toBeInstanceOf(
				TopologyLostError,
			);
		});
	});

	describe("retire", () => {
		let topic: Topic;
		let token: string;
		let retirer: Retirer;
		let labelPrint: SubscriptionStreams;
		let labelVoid: SubscriptionStreams;

		beforeEach(async () => {
			({ topic, token } = uniqueTestTopic());

			const { topology } = await brokers.connect();

			await new Declarer(topology).declare(declaration(topic));
			retirer = new Retirer(topology);
			labelPrint = labelPrintStreams(inspector, token);
			labelVoid = new SubscriptionStreams(inspector, {
				topic: token,
				subscription: "shipping.label_void",
			});
		});

		it("purges a retired subscription's parked messages and keeps its siblings'", async () => {
			await labelPrint.park("parked");
			await labelVoid.park("sibling");

			await retirer.retire(labelPrintOf(topic));

			const { state } = await inspector.manager.streams.info(
				`flume__${token}__park`,
				{ subjects_filter: ">" },
			);

			expect(state.subjects).toEqual({
				[`flume.p.${token}.shipping.label_void`]: 1,
			});
		});

		it("deletes a retired subscription's redrive consumer and purges its redrive subject, keeping its siblings'", async () => {
			await labelPrint.redrive("redriven");
			await labelVoid.redrive("sibling");

			await retirer.retire(labelPrintOf(topic));

			const { state } = await inspector.manager.streams.info(
				`flume__${token}__redrive`,
				{ subjects_filter: ">" },
			);
			const consumers = await inspector.consumers(`flume__${token}__redrive`);

			expect([state.subjects, consumers]).toEqual([
				{ [`flume.r.${token}.shipping.label_void`]: 1 },
				[],
			]);
		});

		it("deletes a retired topic's redrive stream", async () => {
			await retirer.retire(labelPrintOf(topic));

			await retirer.retireTopic(topic, "billing");

			const missing = await rejectionOf(
				inspector.manager.streams.info(`flume__${token}__redrive`),
			);

			expect(missing).toBeInstanceOf(JetStreamApiError);
		});

		it("deletes a retired topic's parking stream", async () => {
			await retirer.retire(labelPrintOf(topic));

			await retirer.retireTopic(topic, "billing");

			const missing = await rejectionOf(
				inspector.manager.streams.info(`flume__${token}__park`),
			);

			expect(missing).toBeInstanceOf(JetStreamApiError);
		});

		it.each([
			["gap record", gapRecordSubject],
			["losses", lossRecordSubject],
		])("deletes a retired topic's %s", async (_, recordSubject) => {
			await retirer.retire(labelPrintOf(topic));
			await inspector.client.publish(recordSubject(topic), new Uint8Array([1]));

			await retirer.retireTopic(topic, "billing");

			expect(
				await inspector.manager.streams.getMessage(TOPOLOGY_STREAM, {
					last_by_subj: recordSubject(topic),
				}),
			).toBeNull();
		});
	});

	describe("entry read", () => {
		it("refuses as disconnected while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await brokers.connect({ servers: [proxy.url] });
			await cutOff(proxy, () => broker.connected, systemClock);

			const refusal = await rejectionOf(
				broker.topology.readEntry({
					kind: "topic",
					topic: uniqueTestTopic().topic,
				}),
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
				const broker = await brokers.connect({
					authenticator: asUser("noentry"),
				});

				const refusal = await rejectionOf(
					broker.topology.readEntry({
						kind: "topic",
						topic: uniqueTestTopic().topic,
					}),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: TopologyReadRefusedError,
						reason: "permission",
						cause: expect.any(Error),
					}),
				);
			});
		});
	});

	describe("topology", () => {
		it("reports the settings of a topic stream it created as declared", async () => {
			const { topic } = uniqueTestTopic();
			const { topics } = declaration(topic);
			const broker = await brokers.connect();
			await new Declarer(broker.topology).declare(declaration(topic));

			const resource = await broker.topology.inspectTopic(topics[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: [
					{ field: "storage", declared: "file", actual: "file" },
					{ field: "retention", declared: "interest", actual: "interest" },
					{ field: "discard", declared: "new", actual: "new" },
					{ field: "max_msgs", declared: -1, actual: -1 },
					{ field: "max_bytes", declared: -1, actual: -1 },
					{ field: "max_age", declared: 0, actual: 0 },
					{ field: "num_replicas", declared: 1, actual: 1 },
					{
						field: "duplicate_window",
						declared: nanos(120_000),
						actual: nanos(120_000),
					},
				],
			});
		});

		it("reports a MaxAge set outside flume on a topic stream it created", async () => {
			const { topic, token } = uniqueTestTopic();
			const { topics } = declaration(topic);
			const broker = await brokers.connect();
			await new Declarer(broker.topology).declare(declaration(topic));
			await inspector.manager.streams.update(`flume__${token}`, {
				...(await inspector.streamConfig(`flume__${token}`)),
				max_age: nanos(HOUR_MS),
			});

			const resource = await broker.topology.inspectTopic(topics[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: expect.arrayContaining([
					{ field: "max_age", declared: 0, actual: nanos(HOUR_MS) },
				]),
			});
		});

		it("reports the settings a topic stream created elsewhere holds", async () => {
			const { topic, token } = uniqueTestTopic();
			const { topics } = declaration(topic);
			const broker = await brokers.connect();
			await inspector.manager.streams.add({
				name: `flume__${token}`,
				subjects: [`flume.t.${token}`],
				storage: StorageType.Memory,
				retention: RetentionPolicy.Limits,
				discard: DiscardPolicy.Old,
				max_msgs: 10,
				max_bytes: 1_000_000,
				max_age: nanos(HOUR_MS),
			});

			const resource = await broker.topology.inspectTopic(topics[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: [
					{ field: "storage", declared: "file", actual: "memory" },
					{ field: "retention", declared: "interest", actual: "limits" },
					{ field: "discard", declared: "new", actual: "old" },
					{ field: "max_msgs", declared: -1, actual: 10 },
					{ field: "max_bytes", declared: -1, actual: 1_000_000 },
					{ field: "max_age", declared: 0, actual: nanos(HOUR_MS) },
					{ field: "num_replicas", declared: 1, actual: 1 },
					{
						field: "duplicate_window",
						declared: nanos(120_000),
						actual: nanos(120_000),
					},
				],
			});
		});

		it("reports a topic stream created elsewhere with another replica count as drift", async () => {
			const { topic, token } = uniqueTestTopic();
			const { topics } = declaration(topic);
			const broker = await brokers.connect({ replicas: 3 });
			await inspector.manager.streams.add({
				name: `flume__${token}`,
				subjects: [`flume.t.${token}`],
				retention: RetentionPolicy.Interest,
				num_replicas: 1,
			});

			const resource = await broker.topology.inspectTopic(topics[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: expect.arrayContaining([
					{ field: "num_replicas", declared: 3, actual: 1 },
				]),
			});
		});

		it("reports the settings a consumer created elsewhere holds, and its ack wait as its lease", async () => {
			const { topic, token } = uniqueTestTopic();
			const { subscriptions } = declaration(topic);
			const broker = await brokers.connect();
			await inspector.manager.streams.add({
				name: `flume__${token}`,
				subjects: [`flume.t.${token}`],
				retention: RetentionPolicy.Interest,
			});
			await inspector.manager.consumers.add(`flume__${token}`, {
				durable_name: "shipping__label_print",
				ack_policy: AckPolicy.All,
				ack_wait: nanos(5_000),
				max_deliver: 3,
			});
			await inspector.manager.streams.add({
				name: `flume__${token}__park`,
				subjects: [`flume.p.${token}.>`],
			});
			await inspector.manager.streams.add({
				name: `flume__${token}__redrive`,
				subjects: [`flume.r.${token}.>`],
				retention: RetentionPolicy.Workqueue,
			});
			await inspector.manager.consumers.add(`flume__${token}__redrive`, {
				durable_name: "shipping__label_print",
				filter_subject: `flume.r.${token}.shipping.label_print`,
				ack_policy: AckPolicy.Explicit,
			});

			const resource = await broker.topology.inspectPosition(subscriptions[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: [
					{ field: "ack_policy", declared: "explicit", actual: "all" },
					{ field: "max_deliver", declared: -1, actual: 3 },
					{ field: "ack_wait", declared: nanos(30_000), actual: nanos(5_000) },
					{ field: "max_ack_pending", declared: -1, actual: 1_000 },
					{
						field: "redrive.ack_policy",
						declared: "explicit",
						actual: "explicit",
					},
					{ field: "redrive.max_deliver", declared: -1, actual: -1 },
					{
						field: "redrive.ack_wait",
						declared: nanos(30_000),
						actual: nanos(30_000),
					},
					{ field: "redrive.max_ack_pending", declared: -1, actual: 1_000 },
				],
				leaseMs: 5_000,
			});
		});

		it("reports the streams that hold a subscription's parked events and redrives in memory", async () => {
			const { topic, token } = uniqueTestTopic();
			const { topics, subscriptions } = declaration(topic);
			const broker = await brokers.connect();
			await broker.topology.createTopic(topics[0]);
			await inspector.manager.streams.add({
				name: `flume__${token}__park`,
				subjects: [`flume.p.${token}.>`],
				storage: StorageType.Memory,
			});
			await inspector.manager.streams.add({
				name: `flume__${token}__redrive`,
				subjects: [`flume.r.${token}.>`],
				storage: StorageType.Memory,
				retention: RetentionPolicy.Workqueue,
			});
			await broker.topology.createPosition(subscriptions[0], "new");

			const resource = await broker.topology.inspectPosition(subscriptions[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: expect.arrayContaining([
					{ field: "parking.storage", declared: "file", actual: "memory" },
					{ field: "redrive.storage", declared: "file", actual: "memory" },
				]),
				leaseMs: 30_000,
			});
		});

		it("creates the instance's broadcast consumer at new messages, holding a delivery for a lease and kept idle for three", async () => {
			const { topic, token } = uniqueTestTopic();
			const sub = labelPrintSubscription({
				topic,
				delivery: DeliveryMode.Broadcast,
				leaseMs: 12_000,
			});
			const broker = await brokers.connect();
			await broker.topology.createTopic(declaration(topic).topics[0]);

			await broker.topology.createPosition(sub, "new");

			const [position] = await inspector.consumers(`flume__${token}`);

			expect({
				deliverPolicy: position.config.deliver_policy,
				ackWait: position.config.ack_wait,
				inactiveThreshold: position.config.inactive_threshold,
			}).toEqual({
				deliverPolicy: DeliverPolicy.New,
				ackWait: nanos(sub.leaseMs),
				inactiveThreshold: nanos(3 * sub.leaseMs),
			});
		});

		it("creates no redrive route for a broadcast subscription", async () => {
			const { topic, token } = uniqueTestTopic();
			const sub = labelPrintSubscription({
				topic,
				delivery: DeliveryMode.Broadcast,
			});
			const broker = await brokers.connect();
			await broker.topology.createTopic(declaration(topic).topics[0]);

			await broker.topology.createPosition(sub, "new");

			expect(
				await inspector.manager.streams
					.info(`flume__${token}__redrive`)
					.catch(() => undefined),
			).toBeUndefined();
		});

		it("reports the ack wait the instance's broadcast consumer holds as its setting and its lease", async () => {
			const { topic, token } = uniqueTestTopic();
			const { topics } = declaration(topic);
			const sub = labelPrintSubscription({
				topic,
				delivery: DeliveryMode.Broadcast,
			});
			const broker = await brokers.connect();
			await broker.topology.createTopic(topics[0]);
			await broker.topology.createPosition(sub, "new");
			const [position] = await inspector.consumers(`flume__${token}`);
			await inspector.manager.consumers.update(
				`flume__${token}`,
				position.name,
				{
					ack_wait: nanos(5_000),
				},
			);

			const resource = await broker.topology.inspectPosition(sub);

			expect(resource).toEqual({
				kind: "present",
				settings: [
					{ field: "ack_policy", declared: "explicit", actual: "explicit" },
					{ field: "max_deliver", declared: -1, actual: -1 },
					{ field: "ack_wait", declared: nanos(30_000), actual: nanos(5_000) },
					{ field: "max_ack_pending", declared: -1, actual: -1 },
				],
				leaseMs: 5_000,
			});
		});

		it("creates the record stream and each topic stream with its replica count", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				await Promise.all(
					["flume_topology", `flume__${token}`].map(
						async (stream) =>
							(await inspector.streamConfig(stream)).num_replicas,
					),
				),
			).toEqual([1, 1]);
		});

		it.each([
			{
				stream: "the record stream",
				create: async (broker: Broker, topic: Topic) => {
					await record.delete();
					return broker.topology.createEntry(
						{ kind: "topic", topic },
						() => new Uint8Array(),
					);
				},
			},
			{
				stream: "a topic stream",
				create: (broker: Broker, topic: Topic) =>
					broker.topology.createTopic(declaration(topic).topics[0]),
			},
		])(
			"asks the server for its replica count as it creates $stream",
			async ({ create }) => {
				const { topic } = uniqueTestTopic();
				const broker = await brokers.connect({ replicas: 3 });

				const creating = await rejectionOf(create(broker, topic));

				expect(creating).toEqual(
					expect.objectContaining({
						constructor: JetStreamApiError,
						code: REPLICAS_NOT_SUPPORTED,
					}),
				);
			},
		);

		describe("when it is the shorter", () => {
			it("governs by the redrive consumer's ack wait, reporting it as its setting", async () => {
				const { topic, token } = uniqueTestTopic();
				const { topics, subscriptions } = declaration(topic);
				const broker = await brokers.connect();
				await broker.topology.createTopic(topics[0]);
				await inspector.manager.streams.add({
					name: `flume__${token}__redrive`,
					subjects: [`flume.r.${token}.>`],
					retention: RetentionPolicy.Workqueue,
				});
				await inspector.manager.consumers.add(`flume__${token}__redrive`, {
					durable_name: "shipping__label_print",
					filter_subject: `flume.r.${token}.shipping.label_print`,
					ack_policy: AckPolicy.Explicit,
					ack_wait: nanos(5_000),
					max_ack_pending: -1,
				});
				await broker.topology.createPosition(subscriptions[0], "new");

				const resource = await broker.topology.inspectPosition(
					subscriptions[0],
				);

				expect(resource).toEqual({
					kind: "present",
					settings: expect.arrayContaining([
						{
							field: "redrive.ack_wait",
							declared: nanos(30_000),
							actual: nanos(5_000),
						},
					]),
					leaseMs: 5_000,
				});
			});
		});
	});
});
