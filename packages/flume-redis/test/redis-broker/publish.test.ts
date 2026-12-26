import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import {
	EventId,
	PublishRefusedError,
	PublishRejectedError,
	Retention,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import {
	cutOff,
	disposeInTurn,
	FaultProxy,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import {
	createFlumeInstance,
	Declarer,
	MAX_PAYLOAD_BYTES,
} from "@joaofnds/flume/adapter/testing";

import { RedisBroker } from "../../src/redis-broker";
import { connectionName } from "../../src/redis-connection-names";
import { topicStreamKey } from "../../src/redis-keys";
import { brokerUrl } from "../broker-url";
import { monitored } from "../monitored-commands";
import { BillingInstances } from "../support/billing-instances";
import { declaration } from "../support/declaration";
import { dropRedialRepliesAfter } from "../support/drop-redial-replies";
import { errorReply } from "../support/error-reply";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { uniqueTopic } from "../support/unique-topic";

const random = new SystemRandom();
const HOUR_MS = 60 * 60 * 1000;
const systemClock = new SystemClock();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	const instances = new BillingInstances();

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => disposeInTurn(instances, brokers));

	afterAll(() => server.disconnect());

	describe("publish", () => {
		describe("when a key of another type holds the topic stream's name", () => {
			it("rejects a publish as lost", async () => {
				const topic = uniqueTopic();
				const broker = await brokers.connect();
				await server.client.set(topicStreamKey(topic), "not a stream");

				const rejection = await rejectionOf(
					broker.publish(
						topic,
						new Uint8Array([1]),
						new EventId({ producer: "billing", value: "e-1" }),
					),
				);

				expect(rejection).toEqual(
					expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "lost",
					}),
				);
			});
		});

		describe("when its user may not append to the topic", () => {
			it("rejects as permission, keeping the server's error and storing nothing", async () => {
				const topic = uniqueTopic();
				const unrestricted = await brokers.connect();
				await new Declarer(unrestricted.topology).declare(declaration(topic));
				await using user = await server.userWithout("xadd");
				const broker = await brokers.connect({ url: user.url });
				const eventId = new EventId({ producer: "billing", value: "e-1" });

				const rejection = await rejectionOf(
					broker.publish(topic, new Uint8Array([1]), eventId),
				);

				expect({
					rejection,
					stored: await server.client.xLen(`flume:{${topic.name}}:stream`),
				}).toEqual({
					rejection: expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "permission",
						eventId: eventId.value,
						cause: errorReply("NOPERM"),
					}),
					stored: 0,
				});
			});
		});

		describe("when it reopened its connection", () => {
			it("refuses as disconnected until the server has said it takes writes", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const instance = createFlumeInstance({ clock: systemClock, random });
				const { topic, broker } = await brokers.declare({
					instance,
					url: proxy.url,
				});
				const publishing = await server.connections.idNamed(
					connectionName(instance, "publish"),
				);
				const unanswered = dropRedialRepliesAfter(proxy, "\r\nINFO\r\n");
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
		});

		describe("when the server is unreachable", () => {
			it("refuses as disconnected", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, broker } = await brokers.declare({ url: proxy.url });
				await cutOff(proxy, () => broker.connected, systemClock);
				const eventId = new EventId({ producer: "billing", value: "e-1" });

				const refusal = await rejectionOf(
					broker.publish(topic, new Uint8Array([1]), eventId),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: PublishRefusedError,
						reason: "disconnected",
						eventId: eventId.value,
					}),
				);
			});
		});

		describe("when nobody created the topic's stream", () => {
			it("rejects as lost without creating it", async () => {
				const topic = uniqueTopic();
				const broker = await brokers.connect();

				const rejection = await rejectionOf(
					broker.publish(
						topic,
						new Uint8Array([1]),
						new EventId({ producer: "billing", value: "e-1" }),
					),
				);

				expect({
					rejection,
					streams: await server.client.exists(`flume:{${topic.name}}:stream`),
				}).toEqual({
					rejection: expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "lost",
					}),
					streams: 0,
				});
			});
		});
	});

	describe("when an emit is a byte over the payload bound", () => {
		it("appends nothing", async () => {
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
});
