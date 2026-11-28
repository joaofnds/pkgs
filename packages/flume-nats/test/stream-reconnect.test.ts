import { describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import { addressFor } from "../src/nats-address";
import { NatsHarness } from "./support/nats-harness";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("NatsStreamsBroker reconnect", () => {
	it("refuses a missing stream after closing and reconnecting", async () => {
		await using harness = await NatsHarness.start("stream-reconnect");
		const topic = new Topic(uniqueTopic());
		await harness.provision({ topics: [topic] });
		const broker = await harness.startBroker();
		await broker.publish(topic, encode("before"));
		await broker.close();
		const stream = addressFor(topic, harness.generation).stream;
		await harness.jsm.streams.delete(stream.name);
		await broker.connect();
		await expect(broker.publish(topic, encode("after"))).rejects.toMatchObject({
			outcome: "refused",
		});
		await expect(harness.jsm.streams.info(stream.name)).rejects.toHaveProperty(
			"code",
			10059,
		);
	});
});
