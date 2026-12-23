import { type DeliveredMessage } from "../index";

export function acks(msg: DeliveredMessage): Promise<void> {
	return msg.ack();
}
