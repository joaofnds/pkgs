import { TopicEntry } from "../adapter";
import { Topic } from "../index";
import { FakeServer } from "../testing/fake-server";
import { agedTopic } from "./aged-topic";

export function recordTopic(
	server: FakeServer,
	topic: Topic,
	maxAgeMs: number,
): void {
	server.state.createEntry(
		{ kind: "topic", topic },
		TopicEntry.of(agedTopic(topic, maxAgeMs), 0).encode(),
	);
}
