import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { Bytes } from "./codec";

export interface Publisher {
	/** Settle within the adapter's own command timeout, since the publish window holds the frame's room until this settles. */
	publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void>;
}
