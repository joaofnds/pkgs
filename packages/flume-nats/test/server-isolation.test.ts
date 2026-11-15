import { describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import { STREAM, subjectFor } from "../src/subject";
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

		await first.jsm.streams.delete(STREAM);

		const retained = await second.jsm.streams.getMessage(STREAM, {
			last_by_subj: subjectFor(topic.name),
		});
		expect(retained?.data).toEqual(new Uint8Array([2]));
	});
});
