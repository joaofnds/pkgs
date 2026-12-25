import { DeliveryMode, SystemRandom, Topic } from "@joaofnds/flume";
import { RetryPolicy, Subscription } from "@joaofnds/flume/adapter";
import { RecordingHandler } from "@joaofnds/flume/testing";

const MAX_TOPIC_NAME_LENGTH = 128;
const MAX_PART_NAME_LENGTH = 64;
const random = new SystemRandom();

export interface LongestNames {
	readonly topic: Topic;
	readonly token: string;
	readonly subscription: Subscription;
	readonly consumer: string;
}

export function longestNames(
	delivery: DeliveryMode = DeliveryMode.Competing,
): LongestNames {
	const id = random.id();
	const topic = new Topic(
		`${"t".repeat(MAX_TOPIC_NAME_LENGTH - id.length - 1)}.${id}`,
	);
	const namespace = "n".repeat(MAX_PART_NAME_LENGTH);
	const name = "s".repeat(MAX_PART_NAME_LENGTH);

	return {
		topic,
		token: topic.name.replaceAll(".", "_"),
		subscription: new Subscription({
			topic,
			namespace,
			name,
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery,
		}),
		consumer: `${namespace}__${name}`,
	};
}
