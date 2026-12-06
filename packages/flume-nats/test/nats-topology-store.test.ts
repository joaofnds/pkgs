import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SystemRandom, Topic } from "@joaofnds/flume";
import {
	AckPolicy,
	DeliverPolicy,
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { connect, NatsConnection } from "@nats-io/transport-node";
import {
	gapRecordSubject,
	TOPOLOGY_STREAM,
	topicStreamName,
	topicSubject,
} from "../src/nats-names";
import { NatsRetentionSweep } from "../src/nats-retention-sweep";
import {
	JetStreamSession,
	NatsTopologyStore,
} from "../src/nats-topology-store";
import { brokerUrl } from "./broker-url";

const random = new SystemRandom();

describe(NatsTopologyStore, () => {
	let connection: NatsConnection;
	let manager: JetStreamManager;
	let client: JetStreamClient;
	let topology: NatsTopologyStore;
	let retention: NatsRetentionSweep;

	beforeAll(async () => {
		connection = await connect({ servers: brokerUrl() });
		manager = await jetstreamManager(connection);
		client = jetstream(connection);
		const session: JetStreamSession = {
			manager,
			client,
			state: { connected: true },
		};
		topology = new NatsTopologyStore(() => session, 1);
		await topology.serverTime();
		retention = new NatsRetentionSweep(() => session);
	});

	afterAll(() => connection.close());

	/** Leaves the gap record a sweep writes for a subscription that never read the topic's message. */
	async function swept(topic: Topic): Promise<void> {
		const stream = topicStreamName(topic);
		await manager.streams.add({
			name: stream,
			subjects: [topicSubject(topic)],
		});
		await client.publish(topicSubject(topic), "1");
		await manager.consumers.add(stream, {
			durable_name: "billing__charge",
			ack_policy: AckPolicy.Explicit,
			deliver_policy: DeliverPolicy.All,
		});
		await retention.sweep({
			topic,
			strategy: "window",
			cutoffMs: Date.now() + 1,
			periodMs: 60_000,
			signal: new AbortController().signal,
			counted: () => {},
			parkings: [],
			expired: () => {},
		});
	}

	async function gapRecordPresent(topic: Topic): Promise<boolean> {
		const record = await manager.streams.getMessage(TOPOLOGY_STREAM, {
			last_by_subj: gapRecordSubject(topic),
		});
		return record !== null;
	}

	describe("deleteTopic", () => {
		it("deletes the topic's gap record", async () => {
			const topic = new Topic(`orders.${random.id()}`);
			await swept(topic);
			const before = await gapRecordPresent(topic);

			await topology.deleteTopic(topic);

			expect({ before, after: await gapRecordPresent(topic) }).toEqual({
				before: true,
				after: false,
			});
		});
	});
});
