import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { EventId, SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	createFlumeInstance,
	Declarer,
	RecordingHandler,
	ThrowingProbe,
} from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { RedisBroker } from "../../src/redis-broker";
import { monitored } from "../monitored-commands";
import { BillingInstances } from "../support/billing-instances";
import { connectionsRunning } from "../support/connections-running";
import { declaration } from "../support/declaration";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { RecordingDeliveries } from "../support/recording-deliveries";
import { RefusingHandler } from "../support/refusing-handler";
import { uniqueTopic } from "../support/unique-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	const instances = new BillingInstances();

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(async () => {
		await instances.stop();
		await brokers.close();
	});

	afterAll(() => server.disconnect());

	describe("connections", () => {
		it("names a control, a publishing and a transaction connection, and one reading connection per subscription", async () => {
			const instance = createFlumeInstance({ clock: systemClock, random });
			const { topic, broker, sub } = await brokers.declare({ instance });

			await brokers.consume(broker, sub, async () => {});

			expect(await server.connections.namesOf(instance.id)).toEqual([
				`flume:${instance.id}:control`,
				`flume:${instance.id}:publish`,
				`flume:${instance.id}:read:${topic.name}:shipping:label`,
				`flume:${instance.id}:transaction`,
			]);
		});

		it("reads and publishes each on the connection of that role, and writes first record entries on the control one", async () => {
			const topic = uniqueTopic();
			const instance = createFlumeInstance({ clock: systemClock, random });
			const broker = await brokers.connect({ instance });
			const declared = declaration(topic);
			const deliveries = new RecordingDeliveries();

			const commands = await monitored(server.client, async () => {
				await new Declarer(broker.topology).declare(declared);
				await brokers.consume(
					broker,
					declared.subscriptions[0],
					deliveries.deliver,
				);
				await broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				await deliveries.untilCount(1);
			});

			expect({
				reads: connectionsRunning(commands, "XREADGROUP"),
				publishes: connectionsRunning(
					commands,
					"XADD",
					`flume:{${topic.name}}:stream`,
					"NOMKSTREAM",
				),
				recordWrites: connectionsRunning(commands, "SET"),
			}).toEqual({
				reads: [`flume:${instance.id}:read:${topic.name}:shipping:label`],
				publishes: [`flume:${instance.id}:publish`],
				recordWrites: [`flume:${instance.id}:control`],
			});
		});

		it("reads each record entry on the control connection", async () => {
			const instance = createFlumeInstance({ clock: systemClock, random });
			const { topic, broker, sub } = await brokers.declare({ instance });

			const commands = await monitored(server.client, async () => {
				await broker.topology.readEntry({ kind: "topic", topic });
				await broker.topology.readEntry({
					kind: "subscription",
					subscription: sub,
				});
			});

			expect(connectionsRunning(commands, "GET")).toEqual([
				`flume:${instance.id}:control`,
			]);
		});
	});

	describe("when the probe throws", () => {
		it("keeps every connection while it delivers", async () => {
			const topic = uniqueTopic();
			const handler = new RecordingHandler();
			const flume = instances.open({}, { probe: new ThrowingProbe() });
			flume.topic(topic.name);
			flume.on({ topic: topic.name, subscription: "invoice" }, handler, {
				slots: 1,
			});
			await flume.start();
			await pollUntil(
				"the subscription's reading connection opens",
				async () =>
					(await server.connections.of(flume.instanceId)).length === 4,
				1_000,
				systemClock,
			);
			const before = await server.connections.of(flume.instanceId);

			await flume.emit(topic.name, "first");
			await flume.emit(topic.name, "second");
			await pollUntil(
				"the second message is handled",
				() => handler.payloads().includes("second"),
				5_000,
				systemClock,
			);

			expect(await server.connections.of(flume.instanceId)).toEqual(before);
		});
	});

	describe("when a handler throws", () => {
		it("keeps every connection while it delivers", async () => {
			const topic = uniqueTopic();
			const handler = new RefusingHandler("first");
			const flume = instances.open();
			flume.topic(topic.name);
			flume.on({ topic: topic.name, subscription: "invoice" }, handler, {
				slots: 1,
			});
			await flume.start();
			await pollUntil(
				"the subscription's reading connection opens",
				async () =>
					(await server.connections.of(flume.instanceId)).length === 4,
				1_000,
				systemClock,
			);
			const before = await server.connections.of(flume.instanceId);

			await flume.emit(topic.name, "first");
			await flume.emit(topic.name, "second");
			await pollUntil(
				"the second message is handled",
				() => handler.handled.includes("second"),
				5_000,
				systemClock,
			);

			expect(await server.connections.of(flume.instanceId)).toEqual(before);
		});
	});
});
