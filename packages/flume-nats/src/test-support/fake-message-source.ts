import { ConsumerNotification, JsMsg } from "@nats-io/jetstream";
import { Dispatch, NatsMessageSource } from "../consumer-drain";
import { Feed } from "./feed";

export class FakeMessageSource
	extends Feed<JsMsg>
	implements NatsMessageSource
{
	readonly notifications = new Feed<ConsumerNotification>();
	stops = 0;
	readonly stalled = false;

	readonly execution = {
		signal: new AbortController().signal,
		assertCanSettle() {},
		assertCanInvoke() {},
		now: () => performance.now(),
	};
	async dispatch(deliver: Dispatch) {
		for await (const msg of this) void deliver(msg, this.execution, () => {});
	}
	status(): AsyncIterable<ConsumerNotification> {
		return this.notifications;
	}

	override stop(): void {
		this.stops += 1;
		super.stop();
		this.notifications.stop();
	}
}
