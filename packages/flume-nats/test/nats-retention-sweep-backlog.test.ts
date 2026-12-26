import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import { SystemClock, Topic, TopologyReadRefusedError } from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";

import { parkingStreamName, topicStreamName } from "../src/nats-names";
import { NatsRetentionSweep } from "../src/nats-retention-sweep";
import { ApiRequests } from "./support/api-requests";
import { createRecordStream } from "./support/create-record-stream";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { retentionSweepOver } from "./support/retention-sweep-over";
import { SweptSubscription } from "./support/swept-subscription";
import { SweptTopic } from "./support/swept-topic";

const systemClock = new SystemClock();

describe(NatsRetentionSweep, () => {
	let inspector: JetStreamInspector;
	let retention: NatsRetentionSweep;
	let topic: Topic;
	let orders: SweptTopic;
	let charge: SweptSubscription;
	let audit: SweptSubscription;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
		retention = retentionSweepOver(inspector, systemClock);
		await createRecordStream(inspector);
	});

	afterAll(() => inspector.close());

	beforeEach(() => {
		orders = new SweptTopic(inspector);
		topic = orders.topic;
		charge = new SweptSubscription(inspector, orders, "charge");
		audit = new SweptSubscription(inspector, orders, "audit");
	});

	describe("backlog", () => {
		it("reads what each competing subscription has yet to receive as its lag, and what its parking holds", async () => {
			await orders.store();
			await charge.declare();
			await charge.consume({ read: 2, acknowledged: [1] });
			await charge.park(2);

			const backlog = await retention.backlog(topic);

			expect(backlog).toEqual([
				{ subscription: charge.address, lag: 3, parked: 2 },
			]);
		});

		it("reads each subscription's lag and parked messages apart from another's on the topic", async () => {
			await orders.store();
			await charge.declare();
			await charge.consume({ read: 2, acknowledged: [1] });
			await audit.declare();
			await audit.consume({ read: 0, acknowledged: [] });
			await charge.park(2);
			await audit.park(1);

			const backlog = await retention.backlog(topic);

			expect(
				Array.from(backlog).sort((a, b) =>
					a.subscription.name.localeCompare(b.subscription.name),
				),
			).toEqual([
				{ subscription: audit.address, lag: 5, parked: 1 },
				{ subscription: charge.address, lag: 3, parked: 2 },
			]);
		});

		it("reads no parked messages for a subscription with no parking", async () => {
			await orders.store();
			await charge.declare();
			await charge.consume({ read: 0, acknowledged: [] });

			const backlog = await retention.backlog(topic);

			expect(backlog).toEqual([
				{ subscription: charge.address, lag: 5, parked: 0 },
			]);
		});

		it("reads no backlog for a topic with no stream", async () => {
			expect(await retention.backlog(topic)).toEqual([]);
		});

		it("leaves out the consumer of each broadcast instance", async () => {
			await orders.store();
			await charge.declare();
			await charge.addInstances("00000000000000aa");

			const backlog = await retention.backlog(topic);

			expect(backlog).toEqual([]);
		});

		it("reads the backlog without listing the topic's consumers, which only the instance that sweeps the topic does", async () => {
			await orders.store();
			await charge.declare();
			await charge.consume({ read: 0, acknowledged: [] });
			await using listings = await ApiRequests.on(
				`$JS.API.CONSUMER.LIST.${topicStreamName(topic)}`,
			);

			await retention.backlog(topic);

			expect(await listings.heard()).toEqual([]);
		});

		describe("when the connection is down", () => {
			it("refuses as disconnected without asking the server", async () => {
				const { connection, manager, client } = inspector;
				const disconnected = retentionSweepOver(
					{ connection, manager, client, state: { connected: false } },
					systemClock,
				);
				await using requests = await ApiRequests.on(
					`$JS.API.STREAM.INFO.${parkingStreamName(topic)}`,
				);

				const refusal = await rejectionOf(disconnected.backlog(topic));

				expect({ refusal, asked: await requests.heard() }).toEqual({
					refusal: expect.objectContaining({
						constructor: TopologyReadRefusedError,
						reason: "disconnected",
					}),
					asked: [],
				});
			});
		});
	});
});
