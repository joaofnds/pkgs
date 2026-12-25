import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";

export interface EmittedEvent {
	readonly topic: Topic;
	readonly eventId: EventId;
}
