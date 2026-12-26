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
	Flume,
	Retention,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";

import { NatsBroker } from "../src/nats-broker";
import {
	parkingStreamName,
	parkingSubject,
	topicStreamName,
	TOPOLOGY_STREAM,
} from "../src/nats-names";
import { MAX_PULL_EXPIRY_MS } from "../src/pull-expiry";
import { asUser } from "./support/as-user";
import { documentedPermissions } from "./support/documented-permissions";
import { grantedPermissions } from "./support/granted-permissions";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { maybeTotalsOf } from "./support/maybe-totals-of";
import { OpenedFlumes } from "./support/opened-flumes";
import { retentionSweepOver } from "./support/retention-sweep-over";
import { storedMessages } from "./support/stored-messages";
import { topicLeftovers } from "./support/topic-leftovers";
import { topicSweep } from "./support/topic-sweep";
import { uniqueTestTopic } from "./support/unique-test-topic";

const ORDERS = new Topic("order.placed");
const PRICES = new Topic("price.changed");
const CHARGE_CARD = { topic: ORDERS.name, subscription: "charge-card" };
const REFRESH_PRICES = { topic: PRICES.name, subscription: "refresh-prices" };
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW = Retention.window({ maxAgeMs: DAY_MS });
const PAST_EVERY_EVENT_MS = Date.UTC(2100, 0);
const SETTLES_WITHIN_MS = 5_000;
const REDRIVEN_WITHIN_MS = MAX_PULL_EXPIRY_MS + SETTLES_WITHIN_MS;

const systemClock = new SystemClock();

describe(NatsBroker, () => {
	const flumes = new OpenedFlumes();
	let inspector: JetStreamInspector;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
	});

	afterAll(() => inspector.close());

	afterEach(() => flumes.stop());

	it("is tested with exactly the permissions the README lists", async () => {
		expect(await grantedPermissions()).toEqual(await documentedPermissions());
	});

	describe("with the permissions of a deploy step", () => {
		const deployer = { broker: { authenticator: asUser("deployer") } };

		it("declares a topic with its subscriptions", async () => {
			const { topic, token } = uniqueTestTopic();
			const deploy = flumes.open(deployer);
			deploy.topic(topic.name);
			deploy.on(
				{ topic: topic.name, subscription: "charge" },
				new RecordingHandler(),
			);

			await deploy.declare({ reconcile: true });

			expect(await topicLeftovers(inspector, token)).toEqual({
				streams: [
					`flume__${token}`,
					`flume__${token}__park`,
					`flume__${token}__redrive`,
				],
				record: {
					[`flume_topology.topic.${token}`]: "active",
					[`flume_topology.sub.${token}.billing.charge`]: "active",
				},
			});
		});

		it("retires a topic with its subscriptions", async () => {
			const { topic, token } = uniqueTestTopic();
			const charge = { topic: topic.name, subscription: "charge" };
			const deploy = flumes.open();
			deploy.topic(topic.name);
			deploy.on(charge, new RecordingHandler());
			await deploy.declare();

			await flumes.open(deployer).retire([charge, { topic: topic.name }]);

			const leftovers = await topicLeftovers(inspector, token);
			expect(leftovers.streams).toEqual([]);
		});
	});

	describe("when a deploy step has declared the topics", () => {
		const chargeCard = new SubscriptionAddress({
			topic: ORDERS,
			namespace: "billing",
			name: "charge-card",
		});
		const refreshPrices = new SubscriptionAddress({
			topic: PRICES,
			namespace: "billing",
			name: "refresh-prices",
		});
		let operator: Flume;
		let probe: FakeProbe;

		beforeAll(async () => {
			await using deploys = new OpenedFlumes();
			const deploy = deploys.open();
			deploy.topic(ORDERS.name, { retention: WINDOW });
			deploy.topic(PRICES.name, { retention: WINDOW });
			deploy.on(CHARGE_CARD, new RecordingHandler(), {
				retry: { maxAttempts: 1 },
			});
			deploy.on(REFRESH_PRICES, new RecordingHandler(), {
				delivery: DeliveryMode.Broadcast,
			});
			await deploy.declare();
		});

		beforeEach(async () => {
			await inspector.manager.streams.purge(topicStreamName(ORDERS));
			await inspector.manager.streams.purge(TOPOLOGY_STREAM, {
				filter: "flume_topology.losses.*",
			});
			probe = new FakeProbe();
			operator = flumes.open();
			await operator.start({ declare: "verify" });
		});

		it("emits with the permissions to emit", async () => {
			const service = flumes.open({
				broker: { authenticator: asUser("emitter") },
				probe,
			});
			await service.start({ declare: "verify" });

			await service.emit(ORDERS.name, "order");

			expect(probe.publishedCalls).toHaveLength(1);
		});

		it("parks, redrives and handles with the permissions to handle", async () => {
			const handler = new RecordingHandler();
			const service = flumes.open({
				broker: { authenticator: asUser("handler") },
				probe,
			});
			service.on(CHARGE_CARD, handler);
			const succeed = handler.fail();
			await service.start({ declare: "verify" });
			await operator.emit(ORDERS.name, "order");
			await pollUntil(
				"the order is parked",
				() => probe.parkedCalls.length === 1,
				SETTLES_WITHIN_MS,
				systemClock,
			);
			succeed();

			const redriven = await service.redrive(CHARGE_CARD, { limit: 10 });

			await pollUntil(
				"the order is handled",
				() => probe.handledCalls.length === 1,
				REDRIVEN_WITHIN_MS,
				systemClock,
			);

			expect({
				redriven,
				ackFailed: probe.ackFailedCalls,
				parked: await service.parked(CHARGE_CARD, { limit: 10 }),
			}).toEqual({
				redriven: { moved: 1, skipped: [] },
				ackFailed: [],
				parked: [],
			});
		});

		it("receives each event with the permissions of a broadcast subscription", async () => {
			const service = flumes.open({
				broker: { authenticator: asUser("broadcaster") },
				probe,
			});
			service.on(REFRESH_PRICES, new RecordingHandler(), {
				delivery: DeliveryMode.Broadcast,
			});
			await service.start({ declare: "verify" });

			await operator.emit(PRICES.name, "price");

			await pollUntil(
				"the price is handled",
				() => probe.handledCalls.length === 1,
				SETTLES_WITHIN_MS,
				systemClock,
			);

			expect(probe.ackFailedCalls).toEqual([]);
		});

		it.each([
			{ user: "handler", subscription: chargeCard },
			{ user: "broadcaster", subscription: refreshPrices },
		])(
			"records a loss of its position with the permissions of a $user",
			async ({ user, subscription }) => {
				await using service = await JetStreamInspector.connect({
					authenticator: asUser(user),
				});
				const retention = retentionSweepOver(service, systemClock);

				await retention.recordLoss(subscription, "messages");

				expect(await maybeTotalsOf(retention, subscription)).toMatchObject({
					unknown: 1,
				});
			},
		);

		it("removes old events and old parked ones with the permissions to sweep", async () => {
			await using service = await JetStreamInspector.connect({
				authenticator: asUser("sweeper"),
			});
			await operator.emit(ORDERS.name, "order");
			await inspector.client.publish(parkingSubject(chargeCard), "parked");

			await retentionSweepOver(service, systemClock).sweep(
				topicSweep(ORDERS, PAST_EVERY_EVENT_MS, {
					parkings: [
						{ subscription: chargeCard, cutoffServerMs: PAST_EVERY_EVENT_MS },
					],
				}),
			);

			expect({
				stored: await storedMessages(
					inspector.manager,
					topicStreamName(ORDERS),
				),
				parked: await storedMessages(
					inspector.manager,
					parkingStreamName(ORDERS),
				),
			}).toEqual({ stored: [], parked: [] });
		});
	});
});
