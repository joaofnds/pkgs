import { Event, EventId, Topic } from "../index";

export function orderEvent(payload: unknown): Event {
	return new Event({
		topic: new Topic("orders"),
		payload,
		id: new EventId({ producer: "billing", value: "order-42" }),
		deliveryCount: 1,
		dispatchedAt: new Date(0),
	});
}
