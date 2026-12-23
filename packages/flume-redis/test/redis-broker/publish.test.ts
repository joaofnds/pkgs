import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	EventId,
	PublishRefusedError,
	PublishRejectedError,
	Retention,
} from "@joaofnds/flume";
import { Declarer, MAX_PAYLOAD_BYTES } from "@joaofnds/flume/testing";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { RedisBroker } from "../../src/redis-broker";
import { connectionName } from "../../src/redis-connection-names";
import { topicStreamKey } from "../../src/redis-keys";
import { rejectionOf } from "../../src/test-support/rejection-of";
import { brokerUrl } from "../broker-url";
import { monitored } from "../monitored-commands";
import { BillingInstances } from "../support/billing-instances";
import { cutOff } from "../support/cut-off";
import { declaration } from "../support/declaration";
import { errorReply } from "../support/error-reply";
import { flumeInstance } from "../support/flume-instance";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { uniqueTopic } from "../support/unique-topic";

const HOUR_MS = 60 * 60 * 1000;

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

	describe("publish", () => {
		it("rejects a publish to a missing topic stream as lost without creating it", async () => {
			const topic = uniqueTopic();
			const broker = await brokers.connect();

			const rejection = await broker
				.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				)
				.catch((reason: unknown) => reason);

			expect(rejection).toBeInstanceOf(PublishRejectedError);
			expect(rejection).toHaveProperty("reason", "lost");
			expect(await server.client.exists(`flume:{${topic.name}}:stream`)).toBe(
				0,
			);
		});

		it("rejects a publish as lost when a key of another type holds the topic stream's name", async () => {
			const topic = uniqueTopic();
			const broker = await brokers.connect();
			await server.client.set(topicStreamKey(topic), "not a stream");

			const rejection = await broker
				.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				)
				.catch((reason: unknown) => reason);

			expect(rejection).toEqual(
				expect.objectContaining({
					constructor: PublishRejectedError,
					reason: "lost",
				}),
			);
		});

		it("rejects as permission when its user may not append to the topic, keeping the server's error and storing nothing", async () => {
			const topic = uniqueTopic();
			await new Declarer((await brokers.connect()).topology).declare(
				declaration(topic),
			);
			await using user = await server.userWithout("xadd");
			const broker = await brokers.connect({ url: user.url });
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			const rejection = await broker
				.publish(topic, new Uint8Array([1]), eventId)
				.then(
					() => "published",
					(error: unknown) => error,
				);

			expect({
				rejection,
				stored: await server.client.xLen(`flume:{${topic.name}}:stream`),
			}).toEqual({
				rejection: expect.objectContaining({
					constructor: PublishRejectedError,
					reason: "permission",
					eventId,
					cause: errorReply("NOPERM"),
				}),
				stored: 0,
			});
		});

		it("refuses as disconnected on a connection it reopened until the server has said it takes writes", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const instance = flumeInstance();
			const { topic, broker } = await brokers.declare({
				instance,
				url: proxy.url,
			});
			const [publishing = 0] = await server.connections.idsNamed(
				connectionName(instance, "publish"),
			);
			const unanswered = proxy.dropRepliesAfter("\r\nINFO\r\n");
			await server.connections.kill(publishing);
			await unanswered;

			const refusal = await rejectionOf(
				broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: PublishRefusedError,
					reason: "disconnected",
				}),
			);
		});

		it("refuses as disconnected while the server is unreachable, so nothing queues", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { topic, broker } = await brokers.declare({ url: proxy.url });
			await cutOff(proxy, broker);
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			const refusal = await broker
				.publish(topic, new Uint8Array([1]), eventId)
				.then(
					() => "published",
					(error: unknown) => error,
				);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: PublishRefusedError,
					reason: "disconnected",
					eventId,
				}),
			);
		});
	});

	it("sends nothing to the server for an emit a byte over the payload bound", async () => {
		const topic = uniqueTopic();
		const flume = instances.open();
		flume.topic(topic.name, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		await flume.start();

		let rejection: unknown;
		const commands = await monitored(server.client, async () => {
			rejection = await rejectionOf(
				flume.emitEncoded(topic.name, new Uint8Array(MAX_PAYLOAD_BYTES + 1)),
			);
		});

		expect({
			rejection,
			appends: commands.filter(({ args }) => args[0] === "XADD"),
		}).toEqual({
			rejection: expect.objectContaining({
				constructor: PublishRejectedError,
				reason: "frame-too-large",
			}),
			appends: [],
		});
	});
});
