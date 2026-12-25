import { Event } from "./event";
import { EventHandler, HandlerContext, validHandler } from "./event-handler";
import { EventId } from "./event-id";
import { InvalidDeclarationError } from "./invalid-declaration-error";
import { PermanentFailure } from "./permanent-failure";
import { TypedTopic } from "./typed-topic";

export class ParsedPayloadHandler<T> implements EventHandler {
	private readonly topic: TypedTopic<T>;
	private readonly handler: EventHandler<T>;

	constructor(topic: TypedTopic<T>, handler: EventHandler<T>) {
		if (typeof topic.parse !== "function") {
			throw new InvalidDeclarationError({
				field: "subscription.topic.parse",
				requirement: "a function that returns the payload or throws",
			});
		}

		this.topic = topic;
		this.handler = validHandler(handler);
	}

	async handle(event: Event, context: HandlerContext): Promise<void> {
		const parsed = new Event({
			topic: event.topic,
			payload: this.parsed(event.payload),
			id: new EventId({ producer: event.producer, value: event.id }),
			deliveryCount: event.deliveryCount,
			dispatchedAt: event.dispatchedAt,
		});

		await this.handler.handle(parsed, context);
	}

	private parsed(payload: unknown): T {
		try {
			return this.topic.parse(payload);
		} catch (cause) {
			throw new PermanentFailure(
				`the parse of topic "${this.topic.name}" refused the payload`,
				{ cause },
			);
		}
	}
}
