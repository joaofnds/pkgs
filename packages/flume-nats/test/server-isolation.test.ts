import { describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import { addressFor, subjectFor } from "../src/nats-address";
import { NatsHarness } from "./support/nats-harness";

describe(NatsHarness, () => {
	it("keeps another account's stream when one account deletes its own", async () => {
		await using first = await NatsHarness.start("isolation-first");
		await using second = await NatsHarness.start("isolation-second");
		const topic = new Topic(uniqueTopic());
		await Promise.all([
			first.provision({ topics: [topic] }),
			second.provision({ topics: [topic] }),
		]);
		const firstBroker = await first.startBroker();
		const secondBroker = await second.startBroker();
		await firstBroker.publish(topic, new Uint8Array([1]));
		await secondBroker.publish(topic, new Uint8Array([2]));

		await first.jsm.streams.delete(
			addressFor(topic, first.generation).stream.name,
		);

		const retained = await second.jsm.streams.getMessage(
			addressFor(topic, first.generation).stream.name,
			{
				last_by_subj: subjectFor(topic),
			},
		);
		expect(retained?.data).toEqual(new Uint8Array([2]));
	});
});
