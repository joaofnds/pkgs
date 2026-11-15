import {
	DeliveredMessage,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { ConnectionError } from "@nats-io/nats-core";
import { NodeConnectionOptions } from "@nats-io/transport-node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NatsStreamsBroker } from "../src/index";
import { durableFor, subjectFor } from "../src/subject";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";

const NATS_URL = "nats://localhost:4223";
const RECONNECT_BUDGET: NodeConnectionOptions = {
	maxReconnectAttempts: 2,
	reconnectTimeWait: 200,
};

function subscription(topic: string, name: string): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		name,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: DeliveryMode.Competing,
	});
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

class Deliveries {
	readonly messages: DeliveredMessage[] = [];

	deliver = async (msg: DeliveredMessage): Promise<void> => {
		this.messages.push(msg);
		await msg.ack();
	};
}

describe("connection loss", () => {
	const open: NatsStreamsBroker[] = [];
	let proxy: FaultProxy;
	let probe: RecordingBrokerProbe;

	beforeEach(async () => {
		proxy = await FaultProxy.start(NATS_URL);
		probe = new RecordingBrokerProbe();
	});

	afterEach(async () => {
		try {
			await Promise.all(open.splice(0).map((broker) => broker.close()));
		} finally {
			proxy.close();
		}
	});

	async function start(
		servers: string,
		brokerProbe = probe,
	): Promise<NatsStreamsBroker> {
		const broker = new NatsStreamsBroker(
			{ nats: { servers, ...RECONNECT_BUDGET }, ackWait: 2000 },
			brokerProbe,
		);
		await broker.connect();
		open.push(broker);
		return broker;
	}

	async function consuming(
		broker: NatsStreamsBroker,
		sub: Subscription,
	): Promise<Deliveries> {
		const deliveries = new Deliveries();
		await broker.consume(sub, deliveries.deliver);
		await broker.publish(sub.topic, encode("before"));
		await waitFor(() => deliveries.messages.length === 1, {
			message: "the consumer should be delivering before the connection is cut",
		});
		return deliveries;
	}

	function spendReconnectBudget(): void {
		proxy.refuseNew();
		proxy.sever();
	}

	describe("when the reconnect budget runs out", () => {
		it("reports the consumer stopped with the close cause", async () => {
			const broker = await start(proxy.url);
			const sub = subscription(uniqueTopic(), "n2");
			await consuming(broker, sub);

			spendReconnectBudget();

			await waitFor(() => probe.consumerStoppedCalls.length > 0, {
				timeout: 10_000,
				message: "a consumer ended by its connection should be reported",
			});
			expect(probe.consumerStoppedCalls).toEqual([
				{
					subject: subjectFor(sub.topic.name),
					durable: durableFor(sub, ""),
					error: expect.any(ConnectionError),
				},
			]);
		});

		it("leaves a broker connected straight to the server delivering", async () => {
			const cut = await start(proxy.url);
			await consuming(cut, subscription(uniqueTopic(), "cut"));
			const directProbe = new RecordingBrokerProbe();
			const direct = await start(NATS_URL, directProbe);
			const sub = subscription(uniqueTopic(), "direct");
			const deliveries = await consuming(direct, sub);
			spendReconnectBudget();
			await waitFor(() => probe.consumerStoppedCalls.length > 0, {
				timeout: 10_000,
				message: "the cut broker should spend its reconnect budget",
			});

			await direct.publish(sub.topic, encode("after"));

			await waitFor(() => deliveries.messages.length === 2, {
				message: "the direct broker should still deliver after the cut",
			});
			expect(directProbe.disconnectedCount).toBe(0);
		});
	});
});
