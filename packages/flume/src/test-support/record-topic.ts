import { Topic, TopologyEntry } from "../index";
import { FakeServer } from "../testing/fake-server";
import { agedTopic } from "./aged-topic";

export function recordTopic(
	server: FakeServer,
	topic: Topic,
	maxAgeMs: number,
): void {
	server.createEntry(
		{ kind: "topic", topic },
		TopologyEntry.forTopic(agedTopic(topic, maxAgeMs), 0).encode(),
	);
}
