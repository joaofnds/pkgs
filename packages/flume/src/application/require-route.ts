import { DeliveryMode } from "../domain/delivery-mode";
import { INSTANCE_ID_FORM, isInstanceId } from "../domain/instance-id";
import { InvalidDeliveryError } from "../domain/invalid-delivery-error";
import { ObservedDelivery } from "./delivery-probe";

/** Refuses a delivery its broker routed to the wrong subscription. */
export function requireRoute({ sub, msg }: ObservedDelivery): void {
	const { instanceId } = msg;
	const broadcast = sub.delivery === DeliveryMode.Broadcast;

	if (!sub.topic.equals(msg.topic))
		throw new InvalidDeliveryError({
			field: "topic",
			requirement: "the subscription topic",
		});

	if (broadcast !== (instanceId !== undefined))
		throw new InvalidDeliveryError({
			field: "instanceId",
			requirement: "present exactly for broadcast deliveries",
		});

	if (instanceId !== undefined && !isInstanceId(instanceId))
		throw new InvalidDeliveryError({
			field: "instanceId",
			requirement: INSTANCE_ID_FORM,
		});
}
