import { DeliveredMessage } from "@joaofnds/flume";

export async function handBackRedriven(
	msg: DeliveredMessage,
	delayMs: number,
): Promise<void> {
	if (msg.route === "redrive") {
		await msg.nack(delayMs);
	} else {
		await msg.ack();
	}
}
