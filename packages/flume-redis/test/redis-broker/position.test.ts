import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import { SystemClock, SystemRandom, TopologyLostError } from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { Subscription } from "@joaofnds/flume/adapter";
import { createFlumeInstance } from "@joaofnds/flume/adapter/testing";

import { RedisBroker } from "../../src/redis-broker";
import { RedisConnection } from "../../src/redis-connection";
import {
	parkingStreamKey,
	redriveStreamKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { RedisTopologyStore } from "../../src/redis-topology-store";
import { RedisTransactions } from "../../src/redis-transactions";
import { declaration } from "../support/declaration";
import { deletingBeforeGroupsRead } from "../support/deleting-before-groups-read";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { OpenedConnections } from "../support/opened-connections";
import { startRetained } from "../support/start-retained";
import { uniqueTopic } from "../support/unique-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => brokers.close());

	afterAll(() => server.disconnect());

	describe("when a subscription's parking stream was deleted outside flume", () => {
		it("finds the position absent with its parking lost", async () => {
			const { broker, sub } = await brokers.declare();
			await server.client.del(parkingStreamKey(sub));

			const position = await broker.topology.inspectPosition(sub);

			expect(position).toEqual({ kind: "absent", lost: ["parking"] });
		});

		it("creates the parking stream again and keeps what the group has read", async () => {
			const { topic, broker, sub } = await brokers.declare();
			await server.client.del(parkingStreamKey(sub));
			const stream = topicStreamKey(topic);
			await server.client.xAdd(stream, "*", { envelope: "held" });

			await broker.topology.createPosition(sub, "new");

			expect([
				await server.client.xInfoStream(parkingStreamKey(sub)),
				await server.client.xInfoGroups(stream),
			]).toEqual([
				expect.objectContaining({ length: 0, "last-generated-id": "0-1" }),
				[expect.objectContaining({ name: "shipping:label", lag: 1 })],
			]);
		});

		describe("when its group went too", () => {
			it("finds both its messages and its parking lost", async () => {
				const { broker, sub } = await brokers.declare();
				await server.client.del(parkingStreamKey(sub));
				await server.groupOf(sub).destroy();

				const position = await broker.topology.inspectPosition(sub);

				expect(position).toEqual({
					kind: "absent",
					lost: ["messages", "parking"],
				});
			});
		});
	});

	describe("when a sweep deletes a stream between the check that it exists and the read of its groups", () => {
		const connections = new OpenedConnections();
		let control: RedisConnection;

		beforeAll(async () => {
			control = await connections.open("inspect-test");
		});

		afterAll(() => connections.close());

		it.each([
			["topic", (sub: Subscription) => topicStreamKey(sub.topic)],
			["redrive", (sub: Subscription) => redriveStreamKey(sub)],
		])(
			"finds the position absent for want of the %s stream",
			async (_, streamOf) => {
				const declared = await brokers.declare();
				const store = new RedisTopologyStore(
					deletingBeforeGroupsRead(control, streamOf(declared.sub)),
					new RedisTransactions(
						control,
						createFlumeInstance({ clock: systemClock, random }),
					),
					"0123456789abcdef",
				);

				const position = await store.inspectPosition(declared.sub).then(
					(found) => found,
					(failure) => failure,
				);

				expect(position).toEqual({ kind: "absent", lost: ["messages"] });
			},
		);
	});

	describe("when a subscription's redrive stream was deleted outside flume", () => {
		it("finds the position absent", async () => {
			const { broker, sub } = await brokers.declare();
			await server.client.del(redriveStreamKey(sub));

			const position = await broker.topology.inspectPosition(sub);

			expect(position).toEqual({ kind: "absent", lost: ["messages"] });
		});

		it("finds the position absent while the stream is back without its group", async () => {
			const { broker, sub } = await brokers.declare();
			const redrive = redriveStreamKey(sub);
			await server.client.del(redrive);
			await server.client.xAdd(redrive, "*", { envelope: "redriven" });

			const position = await broker.topology.inspectPosition(sub);

			expect(position).toEqual({ kind: "absent", lost: ["messages"] });
		});

		it("creates the group again at the start of what the stream holds", async () => {
			const { broker, sub } = await brokers.declare();
			const redrive = redriveStreamKey(sub);
			await server.client.del(redrive);
			await server.client.xAdd(redrive, "*", { envelope: "redriven" });

			await broker.topology.createPosition(sub, "new");

			expect(await server.client.xInfoGroups(redrive)).toEqual([
				expect.objectContaining({ name: "shipping:label", lag: 1 }),
			]);
		});
	});

	describe("when a position starts from what its topic retains", () => {
		it("creates the group at the stream's start", async () => {
			const topic = uniqueTopic();

			await startRetained(await brokers.connect(), topic);

			expect(
				await server.client.xInfoGroups(`flume:{${topic.name}}:stream`),
			).toEqual([
				expect.objectContaining({
					name: "shipping:label",
					"last-delivered-id": "0-0",
				}),
			]);
		});

		it("raises the topic's retained start counter", async () => {
			const topic = uniqueTopic();

			await startRetained(await brokers.connect(), topic);

			expect(await server.client.get(`flume:{${topic.name}}:starts`)).toBe("1");
		});

		it("refuses a retained start on a missing topic stream as lost", async () => {
			const broker = await brokers.connect();
			const declared = declaration(uniqueTopic());

			const failure = await rejectionOf(
				broker.topology.createPosition(declared.subscriptions[0], "retained"),
			);

			expect(failure).toBeInstanceOf(TopologyLostError);
		});

		describe("when the group exists already", () => {
			it("raises the counter again", async () => {
				const topic = uniqueTopic();

				await startRetained(await brokers.connect(), topic, { starts: 2 });

				expect(await server.client.get(`flume:{${topic.name}}:starts`)).toBe(
					"2",
				);
			});
		});
	});
});
