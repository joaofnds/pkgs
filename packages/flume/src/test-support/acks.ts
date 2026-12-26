import { DeliveredMessage } from "../adapter";

export function acks(msg: DeliveredMessage): Promise<void> {
	return msg.ack();
}
