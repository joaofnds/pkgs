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
		topic: Topic;
		owner: string;
		retention: Retention;
		deduplicationWindowMs?: number;
	}) {
		validateName(props.owner, "namespace");

		if (!(props.retention instanceof Retention))
			throw new InvalidDeclarationError({
				field: "retention",
				requirement:
					"a Retention built by Retention.untilAcknowledged or Retention.window",
			});

		this.topic = props.topic;
		this.owner = props.owner;
		this.retention = props.retention;
		this.deduplicationWindowMs = deduplicationWindow(
			props.deduplicationWindowMs,
			props.retention.maxAgeMs,
		);
		Object.freeze(this);
	}
}

function deduplicationWindow(
	declared: number | undefined,
	maxAgeMs: number,
): number {
	if (declared === undefined) return defaultDeduplicationWindow(maxAgeMs);

	if (!isDeduplicationWindow(declared, { maxAgeMs }))
		throw new InvalidDeclarationError({
			field: "deduplicationWindowMs",
			requirement: `an integer from ${MIN_DEDUPLICATION_WINDOW_MS} through ${MAX_DEDUPLICATION_WINDOW_MS} ms and at most the topic's retention.maxAgeMs`,
		});

	return declared;
}
