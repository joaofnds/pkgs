import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { TopicSettings } from "../domain/topic-entry";
import { Deadline } from "../mechanism/deadline";
import { Clock } from "../ports/clock";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { TopologyStore } from "../ports/topology-store";
import { publishFailureOfRead } from "./publish-failure-of-read";

export const LENGTH_READ_PERIOD_MS = 1_000;

interface LengthRead {
	readonly expiry: Deadline;
	readonly length: Promise<number>;
}

export class TopicCapacity {
	private readonly limits = new Map<string, number>();
	private readonly reads = new Map<string, LengthRead>();

	constructor(
		private readonly store: TopologyStore,
		private readonly clock: Clock,
	) {}

	govern(retentions: ReadonlyMap<string, TopicSettings>): void {
		for (const [topicKey, { maxEntries }] of retentions) {
			if (maxEntries === undefined) this.limits.delete(topicKey);
			else this.limits.set(topicKey, maxEntries);
		}
	}

	caps(topic: Topic): boolean {
		return this.limit(topic) !== undefined;
	}

	async admit(topic: Topic, eventId: EventId): Promise<void> {
		const maxEntries = this.limit(topic);
		if (maxEntries === undefined) return;

		const length = await this.lengthBefore(eventId, topic);
		if (length >= maxEntries) throw new PublishRefusedError("full", eventId);
	}

	private limit(topic: Topic): number | undefined {
		if (this.store.capsTopicEntries) return undefined;

		return this.limits.get(topic.name);
	}

	private async lengthBefore(eventId: EventId, topic: Topic): Promise<number> {
		try {
			return await this.length(topic);
		} catch (cause) {
			throw publishFailureOfRead(cause, eventId);
		}
	}

	private length(topic: Topic): Promise<number> {
		const key = topic.name;
		const last = this.reads.get(key);
		if (last !== undefined && !last.expiry.passed) return last.length;

		const read: LengthRead = {
			expiry: new Deadline(this.clock, LENGTH_READ_PERIOD_MS),
			length: this.store.topicLength(topic),
		};

		this.reads.set(key, read);
		read.length.catch(() => {
			if (this.reads.get(key) === read) this.reads.delete(key);
		});

		return read.length;
	}
}
