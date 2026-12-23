import { DeliveryObservation } from "../ports/probe";

export function deliveryObservation(deliveryCount = 1): DeliveryObservation {
	return {
		topic: "user.created",
		id: "1718-0",
		deliveryCount,
		stage: "handler",
		handlerInvoked: true,
	};
}
