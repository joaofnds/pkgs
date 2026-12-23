import { type DeliveredMessage } from "../index";

export function crashesAtAttempt(
	attempt: number,
	otherwise: (msg: DeliveredMessage) => Promise<void>,
): (msg: DeliveredMessage) => Promise<void> {
	return async (msg) => {
		if (msg.deliveryCount === attempt) throw new Error("handler crashed");

		await otherwise(msg);
	};
}
