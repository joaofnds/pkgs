import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { Bytes } from "./codec";

export interface Publisher {
	publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void>;
}
