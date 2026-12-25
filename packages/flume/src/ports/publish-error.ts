import { CausedError } from "./caused-error";
import { EmittedEvent } from "./emitted-event";

export abstract class PublishError extends CausedError {
	readonly topic: string;
	readonly eventId: string;
	readonly producer: string;

	constructor(
		{ topic, eventId }: EmittedEvent,
		outcome: string,
		cause: unknown,
	) {
		super(
			`event "${eventId.value}" for topic "${topic.name}" ${outcome}`,
			cause,
		);
		this.topic = topic.name;
		this.eventId = eventId.value;
		this.producer = eventId.producer;
	}
}
