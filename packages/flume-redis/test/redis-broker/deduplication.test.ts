import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	EventId,
	PublishRefusedError,
	PublishRejectedError,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import {
	createFlumeInstance,
	Declarer,
	FakeClock,
	FakeRandom,
} from "@joaofnds/flume/testing";
import {
	FaultProxy,
	nextTurn,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { RedisBroker } from "../../src/redis-broker";
import { deduplicationConnectionName } from "../../src/redis-connection-names";
import {
	ENVELOPE_FIELD,
	publishMarkerKey,
	topicEntryKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { TransactionContendedError } from "../../src/transaction-contended-error";
import { brokerUrl } from "../broker-url";
import { monitored } from "../monitored-commands";
import { connectionsWatchingTwice } from "../support/connections-watching-twice";
import { declaration } from "../support/declaration";
import { dropRedialRepliesAfter } from "../support/drop-redial-replies";
import { errorReply } from "../support/error-reply";
import { HeldCommands } from "../support/held-commands";
import { InspectedServer } from "../support/inspected-server";
import { onCall } from "../support/on-call";
import { OpenedBrokers } from "../support/opened-brokers";
import { publishNamed } from "../support/publish-named";
import { uniqueTopic } from "../support/unique-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();
const LONGEST_PUBLISH_DEADLINE_MS = 10_000;

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	const retryingAtOnce = createFlumeInstance({
		clock: systemClock,
		random: new FakeRandom(0),
	});

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => brokers.close());

	afterAll(() => server.disconnect());

	describe("publish with deduplication on", () => {
		it("stores each of 500 events raced over 16 connections once", async () => {
			const topic = uniqueTopic();
			const racers = [
				await brokers.connect({
					deduplication: true,
					deduplicationConnections: 8,
				}),
				await brokers.connect({
					deduplication: true,
					deduplicationConnections: 8,
				}),
			];
			await new Declarer(racers[0].topology).declare(declaration(topic));
			const ids = Array.from({ length: 500 }, (_, i) => `e-${i}`);

			await Promise.all(
				ids.flatMap((value) =>
					racers.map((broker) =>
						broker.publish(
							topic,
							new TextEncoder().encode(value),
							new EventId({ producer: "billing", value }),
						),
					),
				),
			);

			const stored = await server.client.xRange(
				topicStreamKey(topic),
				"-",
				"+",
			);

			expect(
				(stored ?? []).map(({ message }) => message[ENVELOPE_FIELD]).sort(),
			).toEqual(ids.sort());
		});

		it("opens its deduplication connections in place of the publishing connection", async () => {
			const instance = createFlumeInstance({ clock: systemClock, random });
			await brokers.connect({
				instance,
				deduplication: true,
				deduplicationConnections: 3,
			});

			expect(await server.connections.namesOf(instance.id)).toEqual([
				`flume:${instance.id}:control`,
				`flume:${instance.id}:publish:1`,
				`flume:${instance.id}:publish:2`,
				`flume:${instance.id}:publish:3`,
				`flume:${instance.id}:transaction`,
			]);
		});

		it("runs one deduplicated emit at a time on each deduplication connection under 32 concurrent emits", async () => {
			const instance = createFlumeInstance({ clock: systemClock, random });
			const { topic, broker } = await brokers.declare({
				instance,
				deduplication: true,
			});

			const commands = await monitored(server.client, async () => {
				await Promise.all(
					Array.from({ length: 32 }, (_, order) =>
						broker.publish(
							topic,
							new Uint8Array([order]),
							new EventId({ producer: "billing", value: `e-${order}` }),
						),
					),
				);
			});

			const pooled = commands.filter(({ connection }) =>
				connection.startsWith(`flume:${instance.id}:publish:`),
			);

			expect({
				emits: pooled.filter(({ args }) => args[0]?.toUpperCase() === "XADD")
					.length,
				connections: new Set(pooled.map(({ connection }) => connection)).size,
				overlapping: connectionsWatchingTwice(pooled),
			}).toEqual({ emits: 32, connections: 16, overlapping: [] });
		});

		describe("when its topic's key comes to hold another type before its transaction", () => {
			it("rejects it as lost and stores it once the topic is back", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, broker } = await brokers.declare({
					url: proxy.url,
					deduplication: true,
				});
				const stream = topicStreamKey(topic);
				const eventId = new EventId({ producer: "billing", value: "e-1" });
				const committing = proxy.stallOn("EXEC");
				const publishing = rejectionOf(publishNamed(broker, topic, eventId));
				await committing;
				await server.client.set(stream, "not a stream");
				proxy.resume();
				const refusal = await publishing;
				await server.client.del(stream);
				await broker.topology.createTopic(declaration(topic).topics[0]);

				await publishNamed(broker, topic, eventId);

				expect({
					refusal,
					stored: await server.client.xLen(stream),
				}).toEqual({
					refusal: expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "lost",
						cause: errorReply("WRONGTYPE"),
					}),
					stored: 1,
				});
			});
		});

		describe("when its topic stream is deleted before its transaction", () => {
			it("rejects it as lost and leaves no marker", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, broker } = await brokers.declare({
					url: proxy.url,
					deduplication: true,
				});
				const eventId = new EventId({ producer: "billing", value: "e-1" });

				const refusal = await rejectionOf(
					new HeldCommands(proxy, "EXEC").whileHeld(
						1,
						() => server.client.del(topicStreamKey(topic)),
						() => publishNamed(broker, topic, eventId),
					),
				);

				expect({
					refusal,
					marker: await server.client.exists(publishMarkerKey(topic, eventId)),
				}).toEqual({
					refusal: expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "lost",
						eventId: eventId.value,
					}),
					marker: 0,
				});
			});
		});

		describe("when writes to its topic's entry abort its transaction", () => {
			it("stores it once on a later attempt", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, broker } = await brokers.declare({
					url: proxy.url,
					deduplication: true,
				});

				const { outcome, held: attempts } = await new HeldCommands(
					proxy,
					"EXEC",
				).whileEveryHeld(
					onCall(1, () =>
						server.entries.rewriteUnchanged(topicEntryKey(topic)),
					),
					() =>
						publishNamed(
							broker,
							topic,
							new EventId({ producer: "billing", value: "e-1" }),
						),
				);

				expect({
					outcome,
					attempts,
					stored: await server.client.xLen(topicStreamKey(topic)),
				}).toEqual({
					outcome: { status: "fulfilled", value: undefined },
					attempts: 2,
					stored: 1,
				});
			});

			it("refuses it as unavailable once 11 attempts were aborted, storing nothing", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const commits = new HeldCommands(proxy, "EXEC");
				const { topic, broker } = await brokers.declare({
					instance: retryingAtOnce,
					url: proxy.url,
					deduplication: true,
				});

				const { outcome, held: attempts } = await commits.whileEveryHeld(
					() => server.entries.rewriteUnchanged(topicEntryKey(topic)),
					() =>
						publishNamed(
							broker,
							topic,
							new EventId({ producer: "billing", value: "e-1" }),
						),
				);

				expect({
					outcome,
					attempts,
					stored: await server.client.xLen(topicStreamKey(topic)),
				}).toEqual({
					outcome: {
						status: "rejected",
						reason: expect.objectContaining({
							constructor: PublishRefusedError,
							reason: "unavailable",
							cause: expect.any(TransactionContendedError),
						}),
					},
					attempts: 11,
					stored: 0,
				});
			});
		});

		describe("when an emit is repeated inside its deduplication window", () => {
			it("leaves the window's end where it was", async () => {
				const { topic, broker } = await brokers.declare({
					deduplication: true,
				});
				const eventId = new EventId({ producer: "billing", value: "e-1" });
				const marker = publishMarkerKey(topic, eventId);
				await publishNamed(broker, topic, eventId);
				await server.client.pExpire(marker, 30_000);
				const endsAtMs = await server.client.pExpireTime(marker);

				await publishNamed(broker, topic, eventId);

				expect(await server.client.pExpireTime(marker)).toBe(endsAtMs);
			});
		});

		describe("when its deduplication window ends before it marks a repeated emit again", () => {
			it("stores the emit anew", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, broker } = await brokers.declare({
					instance: retryingAtOnce,
					url: proxy.url,
					deduplication: true,
				});
				const eventId = new EventId({ producer: "billing", value: "e-1" });
				await publishNamed(broker, topic, eventId);

				await new HeldCommands(proxy, "EXEC").whileHeld(
					1,
					() => server.client.del(publishMarkerKey(topic, eventId)),
					() => publishNamed(broker, topic, eventId),
				);

				expect(await server.client.xLen(topicStreamKey(topic))).toBe(2);
			});
		});

		describe("when its user may not append to the topic", () => {
			it("rejects as permission, storing nothing and leaving no marker", async () => {
				const topic = uniqueTopic();
				await brokers.declare({ topic });
				await using user = await server.userWithout("xadd");
				const broker = await brokers.connect({
					url: user.url,
					deduplication: true,
				});
				const eventId = new EventId({ producer: "billing", value: "e-1" });

				const rejection = await rejectionOf(
					publishNamed(broker, topic, eventId),
				);

				expect({
					rejection,
					stored: await server.client.xLen(topicStreamKey(topic)),
					marker: await server.client.exists(publishMarkerKey(topic, eventId)),
				}).toEqual({
					rejection: expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "permission",
						eventId: eventId.value,
					}),
					stored: 0,
					marker: 0,
				});
			});
		});

		describe("when the options name no number", () => {
			it("opens 16 deduplication connections", async () => {
				const instance = createFlumeInstance({ clock: systemClock, random });
				await brokers.connect({ instance, deduplication: true });

				const names = await server.connections.namesOf(instance.id);
				expect(
					names.filter((name) =>
						name.startsWith(`flume:${instance.id}:publish:`),
					),
				).toHaveLength(16);
			});
		});

		describe("when its topic stream was deleted", () => {
			it("rejects an event and its retry as lost, though the first stored it", async () => {
				const { topic, broker } = await brokers.declare({
					deduplication: true,
				});
				const eventId = new EventId({ producer: "billing", value: "e-1" });
				await broker.publish(topic, new Uint8Array([1]), eventId);
				await server.client.del(topicStreamKey(topic));

				const retry = await rejectionOf(publishNamed(broker, topic, eventId));
				const fresh = await rejectionOf(
					publishNamed(
						broker,
						topic,
						new EventId({ producer: "billing", value: "e-2" }),
					),
				);

				expect({ retry, fresh }).toEqual({
					retry: expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "lost",
						eventId: eventId.value,
					}),
					fresh: expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "lost",
					}),
				});
			});
		});

		describe("when its topic's entry is a tombstone", () => {
			it("rejects an event as retired", async () => {
				const { topic, broker } = await brokers.declare({
					deduplication: true,
				});
				await server.entries.retire(topicEntryKey(topic));
				const eventId = new EventId({ producer: "billing", value: "e-1" });

				const rejection = await rejectionOf(
					publishNamed(broker, topic, eventId),
				);

				expect({
					rejection,
					stored: await server.client.xLen(topicStreamKey(topic)),
				}).toEqual({
					rejection: expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "retired",
						eventId: eventId.value,
					}),
					stored: 0,
				});
			});
		});

		describe("when no connection comes free within the longest publish deadline", () => {
			it("refuses the emit as unavailable", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const clock = new FakeClock();
				const topic = uniqueTopic();
				const broker = await brokers.connect({
					instance: createFlumeInstance({ clock, random }),
					url: proxy.url,
					deduplication: true,
					deduplicationConnections: 1,
				});
				await new Declarer(broker.topology).declare(declaration(topic));
				const held = proxy.stallOn("EXEC");
				void rejectionOf(
					publishNamed(
						broker,
						topic,
						new EventId({ producer: "billing", value: "e-1" }),
					),
				);
				await held;

				let refusedYet = false;
				const waiting = rejectionOf(
					publishNamed(
						broker,
						topic,
						new EventId({ producer: "billing", value: "e-2" }),
					),
				).finally(() => {
					refusedYet = true;
				});

				clock.advance(LONGEST_PUBLISH_DEADLINE_MS - 1);
				await nextTurn();
				const refusedBefore = refusedYet;
				clock.advance(1);
				const refusal = await waiting;

				expect({ refusedBefore, refusal }).toEqual({
					refusedBefore: false,
					refusal: expect.objectContaining({
						constructor: PublishRefusedError,
						reason: "unavailable",
					}),
				});
			});
		});

		describe("when it reopened its connection", () => {
			it("refuses as disconnected while the server has yet to say it takes writes", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const instance = createFlumeInstance({ clock: systemClock, random });
				const { topic, broker } = await brokers.declare({
					instance,
					url: proxy.url,
					deduplication: true,
					deduplicationConnections: 1,
				});
				const publishing = await server.connections.idNamed(
					deduplicationConnectionName(instance, 1),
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
	});
});
