import { Event, Topic } from "../index";

export function orderEvent(payload: unknown): Event {
	return new Event({
		topic: new Topic("orders"),
		payload,
		id: "order-42",
		producer: "billing",
		deliveryCount: 1,
		dispatchedAt: new Date(0),
	});
}
