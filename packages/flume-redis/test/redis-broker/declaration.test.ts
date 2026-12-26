import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import { EventId, SystemClock, SystemRandom } from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import {
	createFlumeInstance,
	Declarer,
	DEFAULT_DEDUPLICATION_WINDOW_MS,
	DEFAULT_PARKING_AGE_MS,
} from "@joaofnds/flume/adapter/testing";
import { FakeClock } from "@joaofnds/flume/testing";

import { RedisBroker } from "../../src/redis-broker";
import { UnexpectedRedisTypeError } from "../../src/unexpected-redis-type-error";
import { declaration } from "../support/declaration";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { retiredLabel } from "../support/retired-label";
import { uniqueTopic } from "../support/unique-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();
const HOUR_MS = 60 * 60 * 1000;

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => brokers.close());

	afterAll(() => server.disconnect());

	describe("declare", () => {
		it("creates the topic stream with no entries and a last id of 0-1", async () => {
			const topic = uniqueTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				await server.client.xInfoStream(`flume:{${topic.name}}:stream`),
			).toEqual(
				expect.objectContaining({ length: 0, "last-generated-id": "0-1" }),
			);
		});

		it("creates the competing group at the stream's end", async () => {
			const topic = uniqueTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				await server.client.xInfoGroups(`flume:{${topic.name}}:stream`),
			).toEqual([
				expect.objectContaining({
					name: "shipping:label",
					"last-delivered-id": "0-1",
				}),
			]);
		});

		it("creates the competing subscription's parking stream with no entries", async () => {
			const topic = uniqueTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				await server.client.xInfoStream(
					`flume:{${topic.name}}:park:shipping:label`,
				),
			).toEqual(
				expect.objectContaining({ length: 0, "last-generated-id": "0-1" }),
			);
		});

		it("creates the competing subscription's redrive stream with no entries and its group at the start", async () => {
			const topic = uniqueTopic();
			const broker = await brokers.connect();
			const redrive = `flume:{${topic.name}}:redrive:shipping:label`;

			await new Declarer(broker.topology).declare(declaration(topic));

			expect([
				await server.client.xInfoStream(redrive),
				await server.client.xInfoGroups(redrive),
			]).toEqual([
				expect.objectContaining({ length: 0, "last-generated-id": "0-1" }),
				[
					expect.objectContaining({
						name: "shipping:label",
						"last-delivered-id": "0-0",
					}),
				],
			]);
		});

		it("indexes the subscription under its topic", async () => {
			const topic = uniqueTopic();
			const broker = await brokers.connect();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				await server.client.sMembers(`flume:{${topic.name}}:subs`),
			).toEqual(["shipping:label"]);
		});

		it("writes each record entry at the server time of the first declaration", async () => {
			const topic = uniqueTopic();
			const broker = await brokers.connect({
				instance: createFlumeInstance({ clock: new FakeClock(), random }),
			});
			const before = await server.timeMs();

			await new Declarer(broker.topology).declare(declaration(topic));

			const after = await server.timeMs();
			const topicEntry = await server.entries.at(`flume:{${topic.name}}:topic`);
			const subscriptionEntry = await server.entries.at(
				`flume:{${topic.name}}:sub:shipping:label`,
			);

			expect(topicEntry).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: expect.any(Number),
				state: "active",
				settings: {
					strategy: "untilAcknowledged",
					maxAgeMs: HOUR_MS,
					deduplicationWindowMs: DEFAULT_DEDUPLICATION_WINDOW_MS,
				},
			});
			expect(subscriptionEntry).toEqual({
				version: 1,
				owner: "shipping",
				declaredAt: expect.any(Number),
				state: "active",
				settings: {
					delivery: "competing",
					leaseMs: 30_000,
					maxAttempts: 3,
					parkingAgeMs: DEFAULT_PARKING_AGE_MS,
				},
			});
			expect(topicEntry.declaredAt).toBeWithin(before, after + 1);
			expect(subscriptionEntry.declaredAt).toBeWithin(before, after + 1);
		});

		describe("when declared again", () => {
			it("changes nothing a first declaration made", async () => {
				const topic = uniqueTopic();
				const first = await brokers.connect();
				await new Declarer(first.topology).declare(declaration(topic));
				await first.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				const firstEntry = await server.entries.at(
					`flume:{${topic.name}}:topic`,
				);
				const second = await brokers.connect();

				await new Declarer(second.topology).declare(declaration(topic));

				expect(await server.entries.at(`flume:{${topic.name}}:topic`)).toEqual(
					firstEntry,
				);
				expect(await server.client.xLen(`flume:{${topic.name}}:stream`)).toBe(
					1,
				);
			});
		});

		describe("when a key of another type holds the stream's name", () => {
			it("refuses it without overwriting it", async () => {
				const topic = uniqueTopic();
				const key = `flume:{${topic.name}}:stream`;
				const broker = await brokers.connect();
				await server.client.set(key, "kept");

				const failure = await rejectionOf(
					new Declarer(broker.topology).declare(declaration(topic)),
				);

				expect([failure, await server.client.get(key)]).toEqual([
					expect.objectContaining({
						constructor: UnexpectedRedisTypeError,
						key,
						type: "string",
					}),
					"kept",
				]);
			});
		});
	});

	describe("retire", () => {
		it("deletes a retired subscription's parking stream", async () => {
			const topic = uniqueTopic();

			await retiredLabel(await brokers.connect(), topic);

			expect(
				await server.client.exists(`flume:{${topic.name}}:park:shipping:label`),
			).toBe(0);
		});

		it("deletes a retired subscription's redrive stream", async () => {
			const topic = uniqueTopic();

			await retiredLabel(await brokers.connect(), topic);

			expect(
				await server.client.exists(
					`flume:{${topic.name}}:redrive:shipping:label`,
				),
			).toBe(0);
		});

		it("deletes the topic stream, its retained start counter, its gap totals, its sweep intents and its sweep lock", async () => {
			const topic = uniqueTopic();
			const retirer = await retiredLabel(await brokers.connect(), topic);
			await server.client.incr(`flume:{${topic.name}}:starts`);
			await server.client.hSet(
				`flume:{${topic.name}}:gaps`,
				"shipping:label",
				"1",
			);
			await server.client.xAdd(`flume:{${topic.name}}:intent`, "*", {
				trimmed: "topic",
			});
			await server.client.set(`flume:{${topic.name}}:sweep`, "another", {
				expiration: { type: "PX", value: 60_000 },
			});

			await retirer.retireTopic(topic, "billing");

			const deleted = ["stream", "starts", "gaps", "intent", "sweep"].map(
				(suffix) => `flume:{${topic.name}}:${suffix}`,
			);

			const keys = await server.keysOf(topic);
			expect(keys.filter((key) => deleted.includes(key))).toEqual([]);
		});

		describe("when the index holds a member no subscription's group name has", () => {
			it("retires the topic", async () => {
				const topic = uniqueTopic();
				const retirer = await retiredLabel(await brokers.connect(), topic);
				await server.client.sAdd(`flume:{${topic.name}}:subs`, "x");

				await retirer.retireTopic(topic, "billing");

				expect(await server.client.exists(`flume:{${topic.name}}:stream`)).toBe(
					0,
				);
			});
		});

		describe("when the index holds a subscription with no entry", () => {
			it("retires the topic", async () => {
				const topic = uniqueTopic();
				const retirer = await retiredLabel(await brokers.connect(), topic);
				await server.client.sAdd(
					`flume:{${topic.name}}:subs`,
					"shipping:ghost",
				);

				await retirer.retireTopic(topic, "billing");

				expect(await server.client.exists(`flume:{${topic.name}}:stream`)).toBe(
					0,
				);
			});
		});
	});
});
