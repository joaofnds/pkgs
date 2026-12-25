import { requireDeliveryCount } from "./delivery-count";
import { EventId } from "./event-id";
import { InvalidDeliveryError } from "./invalid-delivery-error";
import { Topic } from "./topic";

export class Event<T = unknown> {
	readonly topic: Topic;
	readonly payload: T;
	readonly id: string;
	readonly producer: string;
	readonly deliveryCount: number;
	readonly dispatchedAt: Date;

	constructor(props: {
		readonly topic: Topic;
		readonly payload: T;
		readonly id: EventId;
		readonly deliveryCount: number;
		readonly dispatchedAt: Date;
	}) {
		requireDeliveryCount(props.deliveryCount);

		if (Number.isNaN(props.dispatchedAt.getTime())) {
			throw new InvalidDeliveryError({
				field: "dispatch date",
				requirement: "a valid date",
			});
		}

		this.topic = props.topic;
		this.payload = props.payload;
		this.id = props.id.value;
		this.producer = props.id.producer;
		this.deliveryCount = props.deliveryCount;
		this.dispatchedAt = props.dispatchedAt;
	}
}
