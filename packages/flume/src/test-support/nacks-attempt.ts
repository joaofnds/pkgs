import { type DeliveredMessage } from "../index";

export function nacksAttempt(
	attempt: number,
	{
		delayMs,
		otherwise,
	}: {
		readonly delayMs?: number;
		readonly otherwise: (msg: DeliveredMessage) => Promise<void>;
	},
): (msg: DeliveredMessage) => Promise<void> {
	return async (msg) => {
		if (msg.deliveryCount !== attempt) return otherwise(msg);

		await msg.nack(delayMs);
	};
}
