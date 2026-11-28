import { ConsumerNotification, JsMsg } from "@nats-io/jetstream";
import { NatsMessageSource } from "../nats-consumer";
import { Feed } from "./feed";

export class FakeMessageSource
	extends Feed<JsMsg>
	implements NatsMessageSource
{
	readonly notifications = new Feed<ConsumerNotification>();
	stops = 0;

	status(): AsyncIterable<ConsumerNotification> {
		return this.notifications;
	}

	override stop(): void {
		this.stops += 1;
		super.stop();
		this.notifications.stop();
	}
}
