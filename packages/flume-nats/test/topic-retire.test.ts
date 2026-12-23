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
	SubscriptionHealth,
	Topic,
} from "@joaofnds/flume";
import { FakeClock, RecordingHandler } from "@joaofnds/flume/testing";
import { NatsBroker } from "../src/nats-broker";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { OpenedFlumes } from "./support/opened-flumes";
import { TopicInUse } from "./support/topic-in-use";
import { Leftovers, topicLeftovers } from "./support/topic-leftovers";
import { uniqueTestTopic } from "./support/unique-test-topic";

describe(NatsBroker, () => {
	const flumes = new OpenedFlumes();
	let inspector: JetStreamInspector;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
	});

	afterAll(() => inspector.close());

	afterEach(() => flumes.stop());

	describe("when a topic used every way is retired with its subscriptions", () => {
		let topic: Topic;
		let token: string;
		let onlyRetiredEntries: Leftovers;

		beforeAll(async () => {
			const test = uniqueTestTopic();
			await using operators = new OpenedFlumes();

			({ topic, token } = test);
			onlyRetiredEntries = {
				streams: [],
				record: {
					[`flume_topology.sub.${token}.billing.charge`]: "retired",
					[`flume_topology.sub.${token}.billing.refresh-cache`]: "retired",
					[`flume_topology.topic.${token}`]: "retired",
				},
			};
			await new TopicInUse(inspector, test).use();
			await operators
				.open({ clock: new FakeClock() })
				.retire([
					{ topic: topic.name, subscription: "charge" },
					{ topic: topic.name, subscription: "refresh-cache" },
					{ topic: topic.name },
				]);
		}, 30_000);

		it("deletes its topic, redrive and parking streams and keeps only its entries in the record, each retired", async () => {
			expect(await topicLeftovers(inspector, token)).toEqual(
				onlyRetiredEntries,
			);
		});

		describe("and an instance of the previous version starts", () => {
			let subscriptions: readonly SubscriptionHealth[];

			beforeEach(async () => {
				const previous = flumes.open({
					broker: { deduplication: true },
					clock: new FakeClock(),
				});

				previous.topic(topic.name, {
					retention: Retention.window({ maxAgeMs: 60_000 }),
				});
				subscriptions = [
					previous.on(
						{ topic: topic.name, subscription: "charge" },
						new RecordingHandler(),
					),
					previous.on(
						{ topic: topic.name, subscription: "refresh-cache" },
						new RecordingHandler(),
						{
							delivery: DeliveryMode.Broadcast,
						},
					),
				];
				await previous.start();
			});

			it("ends each of its subscriptions as retired", async () => {
				const endings = await Promise.all(
					subscriptions.map((health) => health.terminal),
				);

				expect(endings).toMatchObject([
					{ status: "terminal", reason: "retired" },
					{ status: "terminal", reason: "retired" },
				]);
			});

			it("lets it create nothing", async () => {
				await Promise.all(subscriptions.map((health) => health.terminal));

				expect(await topicLeftovers(inspector, token)).toEqual(
					onlyRetiredEntries,
				);
			});
		});
	});
});
