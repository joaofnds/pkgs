import { type Publisher } from "../adapter";
import { type Bytes, EventId, Topic } from "../index";

export class FailingPublisher implements Publisher {
	constructor(private readonly error: Error) {}

	publish(_topic: Topic, _body: Bytes, _eventId: EventId): Promise<void> {
		return Promise.reject(this.error);
	}
}
