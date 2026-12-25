import { DeliveredMessage } from "@joaofnds/flume/adapter";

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
