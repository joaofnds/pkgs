import {
	defaultDeduplicationWindow,
	isDeduplicationWindow,
	MAX_DEDUPLICATION_WINDOW_MS,
	MIN_DEDUPLICATION_WINDOW_MS,
} from "./deduplication-window";
import { InvalidDeclarationError } from "./invalid-declaration-error";
import { validateName } from "./name";
import { Retention } from "./retention";
import { Topic } from "./topic";

export class TopicDeclaration {
	readonly topic: Topic;
	readonly owner: string;
	readonly retention: Retention;
	readonly deduplicationWindowMs: number;

	constructor(props: {
		readonly topic: Topic;
		readonly owner: string;
		readonly retention: Retention;
		readonly deduplicationWindowMs?: number;
	}) {
		const { topic, owner, retention } = props;

		validateName(owner, "namespace");

		if (!(retention instanceof Retention)) {
			throw new InvalidDeclarationError({
				field: "topic.retention",
				requirement:
					"a Retention built by Retention.untilAcknowledged or Retention.window",
			});
		}

		const deduplicationWindowMs =
			props.deduplicationWindowMs === undefined
				? defaultDeduplicationWindow(retention.maxAgeMs)
				: props.deduplicationWindowMs;

		if (
			!isDeduplicationWindow(deduplicationWindowMs, {
				maxAgeMs: retention.maxAgeMs,
			})
		) {
			throw new InvalidDeclarationError({
				field: "topic.deduplicationWindowMs",
				requirement: `an integer from ${MIN_DEDUPLICATION_WINDOW_MS} through ${MAX_DEDUPLICATION_WINDOW_MS} ms and at most the topic's retention.maxAgeMs`,
			});
		}

		this.topic = topic;
		this.owner = owner;
		this.retention = retention;
		this.deduplicationWindowMs = deduplicationWindowMs;
	}
}
