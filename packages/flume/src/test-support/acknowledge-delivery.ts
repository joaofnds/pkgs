import { DeliveredMessage } from "../index";

export function acknowledgeDelivery(msg: DeliveredMessage): Promise<void> {
	return msg.ack();
}
