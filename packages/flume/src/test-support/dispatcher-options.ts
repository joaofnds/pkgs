import { DeclaredTopics } from "../application/declared-topics";
import { DispatcherOptions } from "../application/dispatcher";
import { GuardedProbe } from "../application/guarded-probe";
import { JsonCodec, type Probe, Topic } from "../index";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { UNSWEPT_TOPICS } from "./unswept-topics";

export function dispatcherOptions(
	broker: FakeBroker,
	{
		topic,
		clock,
		probe,
	}: {
		readonly topic: Topic;
		readonly clock: FakeClock;
		readonly probe: Probe;
	},
): DispatcherOptions {
	const topics = new DeclaredTopics(broker.topology, clock, UNSWEPT_TOPICS);

	topics.add(topic);

	return {
		publisher: broker,
		topics,
		codec: new JsonCodec(),
		clock,
		random: new FakeRandom(),
		probe: new GuardedProbe(probe),
		producer: "test",
		publishDeadlineMs: 5_000,
	};
}
