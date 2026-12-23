import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	MAX_LIVE_FRAME_BYTES,
	RetryPolicy,
	Subscription,
	SweepRefusedError,
	SystemClock,
} from "@joaofnds/flume";
import {
	DEFAULT_LEASE_MS,
	Declarer,
	FakeClock,
	FakeProbe,
	MIN_LEASE_MS,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import {
	FaultProxy,
	holdRedisRepliesAfter,
	pollUntil,
} from "@joaofnds/flume-test-support";
import { ACKNOWLEDGED_TRIM_PERIOD_MS } from "../../src/acknowledged-trim";
import { RedisBroker } from "../../src/redis-broker";
import {
	acknowledgedTrimKey,
	ENVELOPE_FIELD,
	redriveStreamKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { rejectionOf } from "../../src/test-support/rejection-of";
import { brokerUrl } from "../broker-url";
import { monitored } from "../monitored-commands";
import { BillingInstances } from "../support/billing-instances";
import { chargeOf } from "../support/charge-of";
import { claimsThatTrimmed } from "../support/claims-that-trimmed";
import { ConsumerGroup } from "../support/consumer-group";
import { declaration } from "../support/declaration";
import { errorReply } from "../support/error-reply";
import { flumeInstance } from "../support/flume-instance";
import { foreignFrame } from "../support/foreign-frame";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { parkedAs } from "../support/parked-as";
import { publishEach } from "../support/publish-each";
import { RecordingDeliveries } from "../support/recording-deliveries";
import { shortestGapMs } from "../support/shortest-gap-ms";
import { TrimmingFleet } from "../support/trimming-fleet";
import { uniqueTopic } from "../support/unique-topic";

const unbounded = new AbortController().signal;
const systemClock = new SystemClock();

/**
 * How much earlier than a full period two granted claims' MONITOR stamps may
 * sit. The server expires a key at whole milliseconds against a time it
 * reads for the command, which can precede the command's MONITOR stamp by
 * the work it ran before the command in the same pass of its event loop. A
 * claim granted early by a real defect, such as a shorter expiry, sits far
 * more than this below the period.
 */
const CLAIM_STAMP_SLACK_MS = 10;

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers();
	const instances = new BillingInstances();

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(async () => {
		await instances.stop();
		await brokers.close();
	});

	afterAll(() => server.disconnect());

	describe("consume", () => {
		it("acknowledges a delivery on the server when it is acked", async () => {
			const { sub, msg } = await brokers.hold();
			const label = server.groupOf(sub);
			const pendingBefore = await label.pendingCount();

			await msg.ack();

			expect([pendingBefore, await label.pendingCount()]).toEqual([1, 0]);
		});

		it("acknowledges deliveries settled together in one XACK per batch, with no transaction", async () => {
			const { topic, broker, sub } = await brokers.declare({ slots: 4 });
			const deliveries = new RecordingDeliveries();
			await brokers.consume(broker, sub, deliveries.deliver);
			await publishEach(broker, topic, ["e-1", "e-2", "e-3", "e-4"]);
			await pollUntil(
				"four deliveries are held",
				() => deliveries.messages.length === 4,
				10_000,
				systemClock,
			);
			const [first, ...rest] = deliveries.ids;

			const commands = await monitored(server.client, async () => {
				await Promise.all(deliveries.messages.map((msg) => msg.ack()));
			});

			expect(
				commands
					.filter(({ args }) =>
						["XACK", "MULTI", "EXEC"].includes(args[0] ?? ""),
					)
					.map(({ args }) => args),
			).toEqual([
				["XACK", topicStreamKey(topic), "shipping:label", first],
				["XACK", topicStreamKey(topic), "shipping:label", ...rest],
			]);
			expect(await server.groupOf(sub).pendingCount()).toBe(0);
		});

		it("delivers the next event to its only slot while the server has yet to answer the last acknowledgement", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.filterConnections(() =>
				holdRedisRepliesAfter((args) => args[0] === "XACK"),
			);
			const { topic, broker, sub } = await brokers.declare({
				url: proxy.url,
				slots: 1,
			});
			await publishEach(broker, topic, ["e-1", "e-2"]);
			const deliveries = new RecordingDeliveries();

			await brokers.consume(broker, sub, async (msg) => {
				await deliveries.deliver(msg);
				await msg.ack();
			});

			await deliveries.untilCount(2);
		});

		it("asks for claims and redrives once a second while its topic holds a backlog, and otherwise only for new entries", async () => {
			const { topic, broker, sub } = await brokers.declare({
				instance: flumeInstance(new FakeClock()),
				slots: 1,
			});
			await publishEach(broker, topic, ["e-1", "e-2", "e-3", "e-4"]);
			let acknowledged = 0;

			const commands = await monitored(server.client, async () => {
				await brokers.consume(broker, sub, async (msg) => {
					await msg.ack();
					acknowledged++;
				});
				await pollUntil(
					"the backlog is acknowledged",
					() => acknowledged === 4,
					10_000,
					systemClock,
				);
			});

			const redrive = redriveStreamKey(sub);

			expect(
				commands
					.filter(
						({ args }) => args[0] === "XPENDING" || args.includes(redrive),
					)
					.map(({ args }) => [args[0], args.includes(redrive)]),
			).toEqual([
				["XPENDING", true],
				["XPENDING", false],
				["XREADGROUP", true],
			]);
		});

		describe("when its topic removes what every subscription acknowledged", () => {
			it("removes an acknowledged entry from the topic stream", async () => {
				const { topic, msg } = await brokers.hold({
					removesAcknowledged: true,
				});

				await msg.ack();

				await server.streams.untilEmpty(topicStreamKey(topic));
			});

			it("removes a parked entry from the topic stream", async () => {
				const { topic, sub, msg } = await brokers.hold({
					removesAcknowledged: true,
				});

				await msg.park(sub.parkingAddress(), new Uint8Array([7]), unbounded);

				await server.streams.untilEmpty(topicStreamKey(topic));
			});

			it("runs the trim of a stream at most once a second across every instance", async () => {
				const topic = uniqueTopic();
				const stream = topicStreamKey(topic);
				const declared = declaration(topic);
				const subscriptions = ["label", "invoice"].map(
					(name) =>
						new Subscription({
							topic,
							namespace: "shipping",
							name,
							handler: new RecordingHandler(),
							retry: new RetryPolicy({ maxAttempts: 3 }),
							delivery: DeliveryMode.Competing,
						}),
				);
				const first = await brokers.connect();
				const connected = [
					first,
					...(await Promise.all(
						Array.from({ length: 9 }, () => brokers.connect()),
					)),
				];
				await new Declarer(first.topology).declare({
					topics: declared.topics,
					subscriptions,
				});
				const fleet = new TrimmingFleet({
					server,
					brokers,
					topic,
					instances: connected,
				});
				await fleet.acknowledgeAll(subscriptions);
				const commands = await monitored(server.client, () =>
					fleet.publishRounds(3),
				);

				const claims = claimsThatTrimmed(commands, {
					key: acknowledgedTrimKey(topic, stream),
					stream,
				});

				expect(claims.length).toBeGreaterThanOrEqual(2);
				expect(shortestGapMs(claims)).toBeGreaterThanOrEqual(
					ACKNOWLEDGED_TRIM_PERIOD_MS - CLAIM_STAMP_SLACK_MS,
				);
			});

			it("reports a trim the server refused for permission to the consumer's lifetime", async () => {
				await using user = await server.userWithout("xtrim");
				const { consumer, msg } = await brokers.hold({
					url: user.url,
					removesAcknowledged: true,
				});
				const failures: unknown[] = [];
				consumer.lifetime.observeSweepFailures((cause) => failures.push(cause));

				await msg.ack();
				await pollUntil(
					"a trim fails",
					() => failures.length > 0,
					5_000,
					systemClock,
				);

				expect(failures).toEqual([
					expect.objectContaining({
						constructor: SweepRefusedError,
						reason: "permission",
						cause: errorReply("NOPERM"),
					}),
				]);
			});
		});

		describe("when it hands a delivery back", () => {
			it.each([
				{
					delayMs: undefined,
					idleFromMs: DEFAULT_LEASE_MS,
					idleBelowMs: DEFAULT_LEASE_MS + 1_000,
				},
				{
					delayMs: 1_000,
					idleFromMs: DEFAULT_LEASE_MS - 1_000,
					idleBelowMs: DEFAULT_LEASE_MS,
				},
				{ delayMs: DEFAULT_LEASE_MS * 2, idleFromMs: 0, idleBelowMs: 1_000 },
			])(
				"leaves it claimable after a delay of $delayMs ms, capped at the lease, with its count kept",
				async ({ delayMs, idleFromMs, idleBelowMs }) => {
					const { sub, consumer, msg } = await brokers.hold();
					await consumer.stop();

					await msg.nack(delayMs);

					const entry = await ConsumerGroup.onTopic(
						server.client,
						sub,
					).pendingEntry(msg.id);

					expect(entry?.deliveriesCounter).toBe(1);
					expect(entry?.millisecondsSinceLastDelivery).toBeGreaterThanOrEqual(
						idleFromMs,
					);
					expect(entry?.millisecondsSinceLastDelivery).toBeLessThan(
						idleBelowMs,
					);
				},
			);
		});
	});

	describe("when a topic stream holds an entry written outside flume", () => {
		const foreign = [
			{
				shape: "a field beyond its envelope",
				fields: () => ({
					[ENVELOPE_FIELD]: foreignFrame('"charge"'),
					note: "written outside flume",
				}),
			},
			{
				shape: "an envelope above the frame limit",
				fields: () => ({
					[ENVELOPE_FIELD]: Buffer.concat([
						foreignFrame('"charge"'),
						Buffer.alloc(MAX_LIVE_FRAME_BYTES),
					]),
				}),
			},
		];

		it.each(foreign)(
			"parks an entry with $shape once as invalid-envelope and acknowledges it without running its handler",
			async ({ fields }) => {
				const topic = uniqueTopic();
				const probe = new FakeProbe();
				const handler = new RecordingHandler();
				const flume = instances.open({}, { probe });
				flume.topic(topic.name);
				flume.on({ topic: topic.name, subscription: "charge" }, handler);
				await flume.start();

				await server.client.xAdd(topicStreamKey(topic), "*", fields());
				await pollUntil(
					"the entry is parked",
					() => probe.parkedCalls.length > 0,
					5_000,
					systemClock,
				);

				expect({
					runs: handler.events.length,
					parked: (
						await flume.parked(
							{ topic: topic.name, subscription: "charge" },
							{ limit: 10 },
						)
					).map(parkedAs),
					pending: await ConsumerGroup.onTopic(
						server.client,
						chargeOf(topic),
					).pendingCount(),
				}).toEqual({
					runs: 0,
					parked: [["invalid-envelope", 1]],
					pending: 0,
				});
			},
		);
	});

	describe("when its connection drops while an acknowledgement batch waits for its reply", () => {
		it("acknowledges the delivery once the connection is back, so it is handled once", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			const probe = new FakeProbe();
			const flume = instances.open({ url: proxy.url }, { probe });
			flume.topic(topic.name);
			const handler = new RecordingHandler();
			flume.on({ topic: topic.name, subscription: "charge" }, handler, {
				leaseMs: MIN_LEASE_MS,
			});
			await flume.start();
			const acknowledging = proxy.stallOn("XACK");

			await flume.emit(topic.name, { order: 1 });
			await acknowledging;
			proxy.sever();
			proxy.resume();
			await pollUntil(
				"the delivery is acknowledged",
				() => probe.handledCalls.length === 1,
				5_000,
				systemClock,
			);

			expect({
				ackFailed: probe.ackFailedCalls,
				runs: handler.events.map((event) => event.deliveryCount),
				pending: await ConsumerGroup.onTopic(
					server.client,
					chargeOf(topic),
				).pendingCount(),
			}).toEqual({ ackFailed: [], runs: [1], pending: 0 });
		});
	});

	describe("when the signal of a preparation aborts before the server answers its reading connection", () => {
		it("rejects with the signal's reason and leaves no connection open", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { broker, sub } = await brokers.declare({ url: proxy.url });
			const stopping = new AbortController();
			proxy.holdNew();
			const prepared = rejectionOf(
				broker.prepare(
					sub,
					{ leaseMs: DEFAULT_LEASE_MS, removesAcknowledged: false },
					async () => {},
					stopping.signal,
				),
			);
			await pollUntil(
				"the reading connection waits for the server",
				() => proxy.connectionsHeld === 1,
				5_000,
				systemClock,
			);

			stopping.abort(new Error("the consumer stopped"));

			expect(await prepared).toEqual(new Error("the consumer stopped"));

			await pollUntil(
				"the reading connection is closed",
				() => proxy.connectionsHeld === 0,
				5_000,
				systemClock,
			);
		});
	});
});
