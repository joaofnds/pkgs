import { describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import { LIVE_STREAM } from "../src/test-support/addresses";
import { NatsHarness } from "./support/nats-harness";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("NatsStreamsBroker reconnect", () => {
	it("recreates the stream when a reconnect finds it deleted", async () => {
		await using harness = await NatsHarness.start("stream-reconnect");
		const { jsm } = harness;
		const broker = await harness.startBroker();
		await broker.publish(new Topic(uniqueTopic()), encode("before"));
		await broker.close();
		await jsm.streams.delete(LIVE_STREAM.name);

		await broker.connect();
		await broker.publish(new Topic(uniqueTopic()), encode("after"));

		const info = await jsm.streams.info(LIVE_STREAM.name);
		expect(info.config.subjects).toEqual([`${LIVE_STREAM.subjectPrefix}.>`]);
	});
});
