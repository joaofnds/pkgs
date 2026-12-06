import { TopicSettings } from "../domain/topology-entry";
import { DeliveredMessage } from "../ports/consumer";
import { ServerClock } from "./server-clock";

/** The retentions of the topics an instance consumes, measured against server time. */
export class TopicRetention {
	private readonly retentions = new Map<string, TopicSettings>();

	constructor(private readonly serverClock: ServerClock) {}

	govern(retentions: ReadonlyMap<string, TopicSettings>): void {
		for (const [topicKey, retention] of retentions)
			this.retentions.set(topicKey, retention);
	}

	/**
	 * The time a message has left on its topic before its age removes it, or
	 * an unbounded time while the topic's age is unknown or the message came
	 * through a redrive route, which has no age.
	 */
	remainingMs(msg: DeliveredMessage): number {
		if (msg.route === "redrive") return Number.POSITIVE_INFINITY;

		const retention = this.retentions.get(msg.topic.key());
		if (retention === undefined) return Number.POSITIVE_INFINITY;

		return msg.storedAtMs + retention.maxAgeMs - this.serverClock.nowMs();
	}
}
