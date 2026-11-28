import { describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import { subjectFor } from "../src/nats-address";
import { LIVE_STREAM } from "../src/test-support/addresses";
import { NatsHarness } from "./support/nats-harness";

describe(NatsHarness, () => {
	it("keeps another account's stream when one account deletes its own", async () => {
		await using first = await NatsHarness.start("isolation-first");
		await using second = await NatsHarness.start("isolation-second");
		const firstBroker = await first.startBroker();
		const secondBroker = await second.startBroker();
		const topic = new Topic(uniqueTopic());
		await firstBroker.publish(topic, new Uint8Array([1]));
		await secondBroker.publish(topic, new Uint8Array([2]));

		await first.jsm.streams.delete(LIVE_STREAM.name);

		const retained = await second.jsm.streams.getMessage(LIVE_STREAM.name, {
			last_by_subj: subjectFor(topic),
		});
		expect(retained?.data).toEqual(new Uint8Array([2]));
	});
});
