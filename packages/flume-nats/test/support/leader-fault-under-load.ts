import { SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import {
	FaultUnderLoadEvidence,
	faultUnderLoadScenario,
	RequestsInFlight,
} from "@joaofnds/flume-test-support";
import { natsBroker } from "../../src/index";
import { topicStreamName } from "../../src/nats-names";
import { JetStreamInspector } from "./jetstream-inspector";
import { pendingIn, positionsIn, storedEventsIn } from "./jetstream-reads";
import { StreamLeaders } from "./stream-leaders";

const systemClock = new SystemClock();
const random = new SystemRandom();

export function leaderFaultUnderLoad({
	inspector,
	urls,
	leaseMs,
	fault,
}: {
	readonly inspector: JetStreamInspector;
	readonly urls: readonly string[];
	readonly leaseMs: number;
	readonly fault: (
		leaders: StreamLeaders,
		requests: RequestsInFlight,
	) => Promise<void>;
}): Promise<FaultUnderLoadEvidence> {
	const { manager } = inspector;
	const topic = `orders.${random.id()}`;
	const leaders = new StreamLeaders(
		inspector,
		topicStreamName(new Topic(topic)),
		systemClock,
	);

	return faultUnderLoadScenario({
		clock: systemClock,
		random,
		topic,
		leaseMs,
		deliverWithinMs: leaseMs + 15_000,
		confirmAgainWithinMs: 30_000,
		broker: natsBroker({ servers: urls, replicas: 3 }),
		storedEvents: storedEventsIn((read) => read(manager)),
		pending: pendingIn((read) => read(manager)),
		positions: positionsIn((read) => read(manager)),
		fault: (requests) => fault(leaders, requests),
	});
}
