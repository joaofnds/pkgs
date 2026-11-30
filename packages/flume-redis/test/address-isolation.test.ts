import { describe, expect, it } from "bun:test";
import {
	DeadLetter,
	DeliveredMessage,
	DeliveryMode,
	Envelope,
	EventId,
	FrameTooLargeError,
	InvalidFlumeConfigurationError,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import { streamFor } from "../src/index";
import { BrokerHarness } from "./support/harness";

const handler = { async handle() {} };
const retry = new RetryPolicy({ maxAttempts: 1 });

describe("Redis address isolation", () => {
	it("refuses an incompatible revision at the same durable address", async () => {
		await using first = await BrokerHarness.start({
			members: [{ name: "charge", maxAttempts: 1 }],
		});
		await using second = await BrokerHarness.start({
			manifest: first.manifest,
			registration: first.registration,
		});
		const registration = {
			topic: new Topic("orders"),
			name: "charge",
			handler,
			delivery: DeliveryMode.Competing,
		};

		await first.broker.consume(
			new Subscription({ ...registration, retry }),
			async () => {},
		);
		await expect(
			second.broker.consume(
				new Subscription({
					...registration,
					retry: new RetryPolicy({ maxAttempts: 2 }),
				}),
				async () => {},
			),
		).rejects.toBeInstanceOf(InvalidFlumeConfigurationError);
	});
	it("binds competing and broadcast subscriptions to different groups", async () => {
		const topic = new Topic("orders");
		const instanceId = "worker:*>";
		await using harness = await BrokerHarness.start({
			instanceId,
			members: [
				{ name: `cache:${instanceId}`, maxAttempts: 1 },
				{ name: "cache", delivery: "broadcast", instanceId, maxAttempts: 1 },
			],
		});
		const competing = new Subscription({
			topic,
			name: `cache:${instanceId}`,
			handler,
			retry,
			delivery: DeliveryMode.Competing,
		});
		const broadcast = new Subscription({
			topic,
			name: "cache",
			handler,
			retry,
			delivery: DeliveryMode.Broadcast,
		});

		await harness.broker.consume(competing, async () => {});
		await harness.broker.consume(broadcast, async () => {});

		expect(await harness.groupNames(topic.name)).toHaveLength(2);
	});

	it("distinguishes separators in namespaces from separators in subscription names", async () => {
		const topic = new Topic(`${uniqueTopic()}.:orders`);
		await using harness = await BrokerHarness.start({
			topics: [
				{
					name: topic.name,
					subscriptions: [
						{ name: "jobs", namespace: "team:one", maxAttempts: 1 },
						{ name: "one:jobs", namespace: "team", maxAttempts: 1 },
					],
				},
			],
		});
		const delivery = DeliveryMode.Competing;
		const first = new Subscription({
			topic,
			handler,
			retry,
			delivery,
			namespace: "team:one",
			name: "jobs",
		});
		const second = new Subscription({
			topic,
			handler,
			retry,
			delivery,
			namespace: "team",
			name: "one:jobs",
		});

		await harness.broker.consume(first, async () => {});
		await harness.broker.consume(second, async () => {});

		expect(await harness.groupNames(topic.name)).toHaveLength(2);
	});

	it("keeps an independent live audit stream separate from parking", async () => {
		const topic = uniqueTopic();
		const live = new Topic(`${topic}:audit:team:jobs`);
		const parking = new Topic(topic, {
			namespace: "team",
			subscription: "jobs",
			delivery: DeliveryMode.Competing,
		});
		const liveBytes = Buffer.from([0, 0xff]);
		const parkedBytes = new DeadLetter({
			body: liveBytes,
			details: {
				source: { cause: "attempts-exhausted", eventId: "job-id" },
				destination: parking.key(),
				deliveryCount: 2,
				parkedAt: new Date(0),
			},
		}).toBytes();
		await using harness = await BrokerHarness.start({
			topics: [
				{ name: live.name, subscriptions: [] },
				{ name: topic, subscriptions: [{ name: "jobs", namespace: "team" }] },
			],
		});
		await harness.broker.publish(live, liveBytes);
		await harness.broker.publish(parking, parkedBytes);

		expect((await harness.entries(live)).map(({ payload }) => payload)).toEqual(
			[liveBytes],
		);
		expect(
			(await harness.entries(parking)).map(({ payload }) => payload),
		).toEqual([Buffer.from(parkedBytes)]);
	});

	it("publishes beside an application string key named like the topic and leaves it unchanged", async () => {
		const topic = uniqueTopic();
		await using harness = await BrokerHarness.start({
			topics: [{ name: topic, subscriptions: [] }],
		});
		await harness.maint.set(topic, "application value");
		try {
			await harness.broker.publish(new Topic(topic), Buffer.from("event"));

			expect(String(await harness.maint.get(topic))).toBe("application value");
			expect(String(await harness.maint.type(topic))).toBe("string");
			expect(
				(await harness.entries(topic)).map(({ payload }) => String(payload)),
			).toEqual(["event"]);
		} finally {
			await harness.maint.del(topic);
		}
	});

	it("publishes beside an application stream named like the topic and leaves it unchanged", async () => {
		const topic = uniqueTopic();
		await using harness = await BrokerHarness.start({
			topics: [{ name: topic, subscriptions: [] }],
		});
		const own = String(
			await harness.maint.xAdd(topic, "*", { job: "application" }),
		);
		try {
			await harness.broker.publish(new Topic(topic), Buffer.from("event"));

			expect(
				(await harness.maint.xRange(topic, "-", "+"))?.map(
					({ id, message }) => [String(id), String(message.job)],
				),
			).toEqual([[own, "application"]]);
			expect(
				(await harness.entries(topic)).map(({ payload }) => String(payload)),
			).toEqual(["event"]);
		} finally {
			await harness.maint.del(topic);
		}
	});

	it("preserves transferred frame bytes and logical IDs in separate generations", async () => {
		const topic = new Topic(`${uniqueTopic()}:orders`);
		const currentGeneration = `current:*>${uniqueTopic()}`;
		const replacementGeneration = `replacement:*>${uniqueTopic()}`;
		await using current = await BrokerHarness.start({
			generation: currentGeneration,
			topics: [{ name: topic.name, subscriptions: [] }],
		});
		await using replacement = await BrokerHarness.start({
			generation: replacementGeneration,
			topics: [{ name: topic.name, subscriptions: [] }],
		});
		const id = new EventId({ producer: "producer", value: "event" });
		const bytes = new Envelope({
			id,
			dispatchedAt: new Date(10),
			payload: Uint8Array.of(0xff, 0xfe),
		}).toBytes();

		await current.broker.publish(topic, bytes);
		const [copy] = await current.entries(topic);
		await replacement.broker.publish(topic, copy.payload);

		expect(streamFor(topic, currentGeneration)).not.toBe(
			streamFor(topic, replacementGeneration),
		);
		const [original, reintroduced] = await Promise.all([
			current.entries(topic),
			replacement.entries(topic),
		]);
		expect(original.map(({ payload }) => payload)).toEqual([
			Buffer.from(bytes),
		]);
		expect(reintroduced.map(({ payload }) => payload)).toEqual([
			Buffer.from(bytes),
		]);
		expect(Envelope.parse(reintroduced[0].payload).id).toEqual(id);
	});

	it("delivers the broadcast instance ID with each message", async () => {
		const topic = new Topic("orders");
		const instanceId = "instance:*>";
		await using harness = await BrokerHarness.start({
			members: [
				{ name: "cache", delivery: "broadcast", instanceId, maxAttempts: 1 },
			],
		});
		const delivery = Promise.withResolvers<DeliveredMessage>();
		await harness.broker.consume(
			new Subscription({
				topic,
				name: "cache",
				handler,
				retry,
				instanceId,
				delivery: DeliveryMode.Broadcast,
			}),
			async (msg) => {
				await msg.ack();
				delivery.resolve(msg);
			},
		);

		await harness.broker.publish(topic, Uint8Array.of(0xff));

		expect((await delivery.promise).instanceId).toBe(instanceId);
	});
});

describe("Redis publish frame limits", () => {
	it.each([
		{ address: "live", maximum: MAX_LIVE_FRAME_BYTES, parking: undefined },
		{
			address: "parking",
			maximum: MAX_PARKING_FRAME_BYTES,
			parking: { subscription: "jobs", delivery: DeliveryMode.Competing },
		},
	])(
		"admits the maximum $address frame and rejects the next byte without appending",
		async ({ maximum, parking }) => {
			const topic = new Topic(uniqueTopic(), parking);
			await using harness = await BrokerHarness.start({
				topics: [
					{
						name: topic.name,
						subscriptions: parking ? [{ name: "jobs" }] : [],
					},
				],
			});
			await harness.broker.publish(topic, new Uint8Array(maximum));

			const oversized = harness.broker.publish(
				topic,
				new Uint8Array(maximum + 1),
			);

			await expect(oversized).rejects.toMatchObject({
				outcome: "refused",
				cause: expect.any(FrameTooLargeError),
			});
			const entries = await harness.entries(topic);
			expect(entries.map(({ payload }) => payload.length)).toEqual([maximum]);
		},
	);
});
