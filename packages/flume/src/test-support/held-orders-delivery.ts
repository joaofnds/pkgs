import { Topic } from "../index";
import { HeldAcknowledgement } from "./held-acknowledgement";

export function heldOrdersDelivery(): HeldAcknowledgement {
	return new HeldAcknowledgement({
		topic: new Topic("orders"),
		id: "7",
		body: new Uint8Array(),
		deliveryCount: 1,
		storedAtMs: 0,
		route: "topic",
	});
}
