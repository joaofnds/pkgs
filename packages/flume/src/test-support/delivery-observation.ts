import { DeliveryObservation } from "../ports/probe";

export function deliveryObservation(deliveryCount = 1): DeliveryObservation {
	return {
		topic: "user.created",
		messageId: "1718-0",
		deliveryCount,
		stage: "handler",
		handlerInvoked: true,
	};
}
