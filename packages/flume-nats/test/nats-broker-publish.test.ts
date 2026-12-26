import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import {
	EventId,
	PublishRefusedError,
	PublishRejectedError,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import {
	cutOff,
	elapsed,
	FaultProxy,
	pollUntil,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { Declarer } from "@joaofnds/flume/adapter/testing";
import { FakeClock } from "@joaofnds/flume/testing";
import { JetStreamApiError } from "@nats-io/jetstream";
import { RequestError, TimeoutError } from "@nats-io/transport-node";

import { NatsBroker } from "../src/nats-broker";
import { topicSubject } from "../src/nats-names";
import { IN_PROCESS_RETRY_DELAY_MS } from "../src/repeated-while-in-process";
import { undecided } from "../src/test-support/undecided";
import { brokerUrl } from "./broker-url";
import { asUser } from "./support/as-user";
import { declaration } from "./support/declaration";
import { deniedByServer } from "./support/denied-by-server";
import { inProcessAnswers } from "./support/in-process-answers";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { messageIds } from "./support/message-ids";
import { OpenedBrokers } from "./support/opened-brokers";
import { publishedEach } from "./support/published-each";
import { uniqueTestTopic } from "./support/unique-test-topic";
import { uniqueTopic } from "./support/unique-topic";
import { untilWaitingPast } from "./support/until-waiting-past";

const systemClock = new SystemClock();
const random = new SystemRandom();
const DUPLICATE_IN_PROCESS = 10158;
const LAST_REQUEST_MS = 50;

describe(NatsBroker, () => {
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	let inspector: JetStreamInspector;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
	});

	afterAll(() => inspector.close());

	afterEach(() => brokers.close());

	describe("topic length", () => {
		it("reads how many messages the topic's stream holds", async () => {
			const topic = uniqueTopic();
			const broker = await brokers.connect();
			await new Declarer(broker.topology).declare(declaration(topic));
			await publishedEach(broker, topic, [1, 2]);

			const length = await broker.topology.topicLength(topic);

			expect(length).toBe(2);
		});
	});

	describe("publish", () => {
		it("stores an event published twice once, under the message ID of its namespace and event id, with deduplication on", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect({ deduplication: true });
			await new Declarer(broker.topology).declare(declaration(topic));
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			await broker.publish(topic, new Uint8Array([1]), eventId);
			await broker.publish(topic, new Uint8Array([1]), eventId);

			expect(await messageIds(inspector.manager, `flume__${token}`)).toEqual([
				"billing:e-1",
			]);
		});

		it("stores an event published twice twice, with no message ID, with deduplication off", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();
			await new Declarer(broker.topology).declare(declaration(topic));
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			await broker.publish(topic, new Uint8Array([1]), eventId);
			await broker.publish(topic, new Uint8Array([1]), eventId);

			expect(await messageIds(inspector.manager, `flume__${token}`)).toEqual([
				"",
				"",
			]);
		});

		describe("when the server keeps answering that a copy is still in process", () => {
			it("gives up once 10 s have passed since its first attempt, cutting short the wait of its last request", async () => {
				const topic = uniqueTopic();
				const clock = new FakeClock();
				const broker = await brokers.connect({ clock, deduplication: true });
				await using responder = await inProcessAnswers(topicSubject(topic));
				const idle = clock.pendingTimers;
				const eventId = new EventId({ producer: "billing", value: "e-1" });
				const publishing = rejectionOf(
					broker.publish(topic, new Uint8Array([1]), eventId),
				);
				await untilWaitingPast(idle, clock);
				responder.silence();

				clock.advance(10_000 - LAST_REQUEST_MS);
				const silencedAt = systemClock.monotonicNow();
				const failure = await publishing;
				const waitedMs = systemClock.monotonicNow() - silencedAt;
				await pollUntil(
					"the responder has the last request",
					() => responder.requests >= 2,
					5_000,
					systemClock,
				);

				expect({
					failure,
					requests: responder.requests,
					cutShort: waitedMs < 5_000,
				}).toEqual({
					failure: undecided(expect.any(TimeoutError)),
					requests: 2,
					cutShort: true,
				});
			});

			it("leaves the publish undecided once its connection drops, since its first copy may be stored", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const topic = uniqueTopic();
				const clock = new FakeClock();
				const broker = await brokers.connect({
					clock,
					servers: [proxy.url],
					deduplication: true,
				});
				await using _ = await inProcessAnswers(topicSubject(topic));
				const idle = clock.pendingTimers;
				const eventId = new EventId({ producer: "billing", value: "e-1" });
				const publishing = rejectionOf(
					broker.publish(topic, new Uint8Array([1]), eventId),
				);
				await untilWaitingPast(idle, clock);
				await cutOff(proxy, () => broker.connected, systemClock);

				clock.advance(2 * IN_PROCESS_RETRY_DELAY_MS);

				expect(await publishing).toEqual(
					undecided(
						expect.objectContaining({
							constructor: JetStreamApiError,
							code: DUPLICATE_IN_PROCESS,
						}),
					),
				);
			});
		});

		describe("when its user may not publish to the topic", () => {
			it("rejects as permission, keeping the server's error and storing nothing", async () => {
				const { topic, token } = uniqueTestTopic();
				const unrestricted = await brokers.connect();
				await new Declarer(unrestricted.topology).declare(declaration(topic));
				const broker = await brokers.connect({
					authenticator: asUser("nopublish"),
				});
				const eventId = new EventId({ producer: "billing", value: "e-1" });

				const rejection = await rejectionOf(
					broker.publish(topic, new Uint8Array([1]), eventId),
				);

				const info = await inspector.manager.streams.info(`flume__${token}`);
				expect({
					rejection,
					stored: info.state.messages,
				}).toEqual({
					rejection: expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "permission",
						eventId: eventId.value,
						cause: deniedByServer(),
					}),
					stored: 0,
				});
			});
		});

		describe("when the server is unreachable", () => {
			it("refuses as disconnected at once", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const topic = uniqueTopic();
				const broker = await brokers.connect({ servers: [proxy.url] });
				await new Declarer(broker.topology).declare(declaration(topic));
				await cutOff(proxy, () => broker.connected, systemClock);
				const eventId = new EventId({ producer: "billing", value: "e-1" });

				const refusal = await Promise.race([
					rejectionOf(broker.publish(topic, new Uint8Array([1]), eventId)),
					elapsed(0, systemClock).then(() => "still waiting"),
				]);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: PublishRefusedError,
						reason: "disconnected",
						eventId: eventId.value,
					}),
				);
			});
		});

		describe("when its topic stream was deleted", () => {
			it("rejects as lost, keeping the server's error", async () => {
				const { topic, token } = uniqueTestTopic();
				const broker = await brokers.connect();
				await new Declarer(broker.topology).declare(declaration(topic));
				await inspector.manager.streams.delete(`flume__${token}`);
				const eventId = new EventId({ producer: "billing", value: "e-1" });

				const rejection = await rejectionOf(
					broker.publish(topic, new Uint8Array([1]), eventId),
				);

				expect(rejection).toEqual(
					expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "lost",
						eventId: eventId.value,
						cause: expect.any(RequestError),
					}),
				);
			});
		});
	});
});
