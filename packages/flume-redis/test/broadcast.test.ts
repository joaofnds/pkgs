import { describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryMode,
	EventHandler,
	RetryPolicy,
	StartFrom,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { BrokerHarness } from "./support/harness";

const NOOP: EventHandler = { async handle() {} };

const _FAST_BROADCAST = { heartbeatInterval: 25, heartbeatTtl: 100 };

function sub(
	topic: string,
	name: string,
	options: { delivery?: DeliveryMode; startFrom?: StartFrom } = {},
): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		name,
		handler: NOOP,
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: options.delivery ?? DeliveryMode.Competing,
		startFrom: options.startFrom,
	});
}

function broadcastSub(topic: string, name: string): Subscription {
	return sub(topic, name, { delivery: DeliveryMode.Broadcast });
}

class Deliveries {
	readonly messages: DeliveredMessage[] = [];

	deliver = async (msg: DeliveredMessage): Promise<void> => {
		this.messages.push(msg);
		await msg.ack();
	};

	bodies(): string[] {
		return this.messages.map((m) => new TextDecoder().decode(m.body));
	}
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("stable broadcast delivery", () => {
	it("delivers every event to each instance's own per-instance group", async () => {
		const topic = uniqueTopic();
		const topics = [
			{
				name: topic,
				subscriptions: ["inst-a", "inst-b"].map((instanceId) => ({
					name: "cache",
					delivery: DeliveryMode.Broadcast,
					instanceId,
					maxAttempts: 3,
				})),
			},
		];
		await using a = await BrokerHarness.start({ topics, instanceId: "inst-a" });
		await using b = await BrokerHarness.start({
			manifest: a.manifest,
			registration: a.registration,
			instanceId: "inst-b",
		});
		const da = new Deliveries();
		const db = new Deliveries();
		await a.broker.consume(broadcastSub(topic, "cache"), da.deliver);
		await b.broker.consume(broadcastSub(topic, "cache"), db.deliver);

		await a.broker.publish(new Topic(topic), encode("invalidate"));

		await waitFor(() => da.messages.length === 1 && db.messages.length === 1, {
			message: "both instances should receive the broadcast event",
		});
		expect(da.bodies()).toEqual(["invalidate"]);
		expect(db.bodies()).toEqual(["invalidate"]);
		expect((await a.groupNames(topic)).sort()).toEqual(
			[
				a.group(topic, "cache", { instanceId: "inst-a" }),
				b.group(topic, "cache", { instanceId: "inst-b" }),
			].sort(),
		);
	});
});
