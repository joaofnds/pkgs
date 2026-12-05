import { DeliveredMessage } from "../ports/consumer";
import { ServerClock } from "./server-clock";

/** The ages of the topics an instance consumes, measured against server time. */
export class TopicRetention {
	private readonly ages = new Map<string, number>();

	constructor(private readonly serverClock: ServerClock) {}

	govern(ages: ReadonlyMap<string, number>): void {
		for (const [topicKey, maxAgeMs] of ages) this.ages.set(topicKey, maxAgeMs);
	}

	/**
	 * The time a message has left on its topic before its age removes it, or
	 * an unbounded time while the topic's age is unknown or the message came
	 * through a redrive route, which has no age.
	 */
	remainingMs(msg: DeliveredMessage): number {
		if (msg.route === "redrive") return Number.POSITIVE_INFINITY;

		const maxAgeMs = this.ages.get(msg.topic.key());
		if (maxAgeMs === undefined) return Number.POSITIVE_INFINITY;

		return msg.storedAtMs + maxAgeMs - this.serverClock.nowMs();
	}
}
