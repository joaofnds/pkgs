import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	InvalidFlumeConfigurationError,
	SystemClock,
	SystemRandom,
	Topic,
	TopicDeclaration,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { FaultProxy, rejectionOf } from "@joaofnds/flume-test-support";
import { jetstreamManager, StorageType } from "@nats-io/jetstream";
import { connect, TimeoutError } from "@nats-io/transport-node";
import { UNANSWERED_FOR_MS } from "../src/jetstream-answers";
import { parkingStreamName, parkingSubjects } from "../src/nats-names";
import { NatsTopologyStore } from "../src/nats-topology-store";
import { brokerUrl } from "./broker-url";
import { asUser } from "./support/as-user";
import { declaration } from "./support/declaration";
import { deletingAtItsUpdate } from "./support/deleting-at-its-update";
import { deniedByServer } from "./support/denied-by-server";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { labelPrintOf } from "./support/label-print-of";
import { OpenedBrokers } from "./support/opened-brokers";
import { uniqueTopic } from "./support/unique-topic";
import { untilWaitingPast } from "./support/until-waiting-past";

const systemClock = new SystemClock();
const random = new SystemRandom();
const ANSWERED_WITHIN_MS = 200;

describe(NatsTopologyStore, () => {
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	let topic: Topic;
	let declared: TopicDeclaration;

	beforeEach(() => {
		topic = uniqueTopic();
		[declared] = declaration(topic).topics;
	});

	afterEach(() => brokers.close());

	it("refuses as permission a topic's length its user may not read, keeping the server's error", async () => {
		const broker = await brokers.connect({ authenticator: asUser("noinfo") });

		expect(await rejectionOf(broker.topology.topicLength(topic))).toEqual(
			expect.objectContaining({
				constructor: TopologyReadRefusedError,
				reason: "permission",
				cause: deniedByServer(),
			}),
		);
	});

	it("refuses as permission a position its user may not delete, keeping the server's error", async () => {
		const broker = await brokers.connect({ authenticator: asUser("nopurge") });

		expect(
			await rejectionOf(broker.topology.deletePosition(labelPrintOf(topic))),
		).toEqual(
			expect.objectContaining({
				constructor: TopologyWriteRefusedError,
				reason: "permission",
				cause: deniedByServer(),
			}),
		);
	});

	describe("when it keeps several replicas on a server outside a cluster", () => {
		const oneReplica = {
			field: "replicas",
			requirement: "1, since the server is not part of a cluster",
		};

		it("names the option when it creates a topic", async () => {
			const broker = await brokers.connect({ replicas: 3 });

			expect(await rejectionOf(broker.topology.createTopic(declared))).toEqual(
				new InvalidFlumeConfigurationError(oneReplica),
			);
		});

		it("names the option when it reconciles a topic that has one", async () => {
			const single = await brokers.connect({ replicas: 1 });
			await single.topology.createTopic(declared);
			const broker = await brokers.connect({ replicas: 3 });

			expect(
				await rejectionOf(broker.topology.reconcileTopic(declared)),
			).toEqual(new InvalidFlumeConfigurationError(oneReplica));
		});
	});

	describe("when a stream is deleted while it is reconciled", () => {
		let inspector: JetStreamInspector;

		beforeEach(async () => {
			inspector = await JetStreamInspector.connect();
		});

		afterEach(() => inspector.close());

		it("leaves the topic missing", async () => {
			const topology = deletingAtItsUpdate(inspector);
			await topology.createTopic(declared);

			await topology.reconcileTopic(declared);

			expect(await topology.inspectTopic(declared)).toEqual({ kind: "absent" });
		});

		it("leaves the subscription's parking missing", async () => {
			const topology = deletingAtItsUpdate(inspector);
			const [subscription] = declaration(topic).subscriptions;
			await topology.createTopic(declared);
			await inspector.manager.streams.add({
				name: parkingStreamName(topic),
				subjects: [parkingSubjects(topic)],
				storage: StorageType.Memory,
			});
			await topology.createPosition(subscription, "new");

			await topology.reconcilePosition(subscription);

			expect(await topology.inspectPosition(subscription)).toEqual({
				kind: "absent",
				lost: ["parking"],
			});
		});
	});

	describe("when the server leaves a request unanswered for thirty seconds", () => {
		let proxy: FaultProxy;
		let proxied: JetStreamInspector;
		let clock: FakeClock;
		let topology: NatsTopologyStore;

		beforeEach(async () => {
			proxy = await FaultProxy.start(brokerUrl());

			const connection = await connect({ servers: proxy.url });

			proxied = new JetStreamInspector(
				connection,
				await jetstreamManager(connection, { timeout: ANSWERED_WITHIN_MS }),
			);
			clock = new FakeClock();
			topology = new NatsTopologyStore({
				session: () => proxied,
				replicas: 1,
				instance: { id: "one", clock, random: new SystemRandom() },
			});
		});

		afterEach(async () => {
			proxy.resume();
			await proxied.close();
			proxy.close();
		});

		it("refuses a topic's inspection as unavailable", async () => {
			const asked = proxy.stallOn("STREAM.INFO");
			const refusal = rejectionOf(topology.inspectTopic(declared));
			await asked;
			await untilWaitingPast(0, clock);

			clock.advance(UNANSWERED_FOR_MS);

			expect(await refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "unavailable",
					cause: expect.any(TimeoutError),
				}),
			);
		});

		it("refuses a topic's creation as unavailable", async () => {
			const asked = proxy.stallOn("STREAM.CREATE");
			const refusal = rejectionOf(topology.createTopic(declared));
			await asked;
			await untilWaitingPast(0, clock);

			clock.advance(UNANSWERED_FOR_MS);

			expect(await refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason: "unavailable",
					cause: expect.any(TimeoutError),
				}),
			);
		});
	});
});
