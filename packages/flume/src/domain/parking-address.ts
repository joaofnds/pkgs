import { DeliveryMode, validateDeliveryMode } from "./delivery-mode";
import { INSTANCE_ID_FORM, isInstanceId } from "./instance-id";
import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";
import { validateName } from "./name";
import { Topic } from "./topic";

export class ParkingAddress {
	readonly topic: Topic;
	readonly namespace: string;
	readonly subscription: string;
	readonly delivery: DeliveryMode;
	readonly instanceId?: string;
	private readonly identity: string;

	constructor(props: {
		topic: Topic;
		namespace: string;
		subscription: string;
		delivery: DeliveryMode;
		instanceId?: string;
	}) {
		const { topic, namespace, subscription, delivery, instanceId } = props;
		validateName(subscription, "subscription");
		validateName(namespace, "namespace");
		validateDeliveryMode(delivery, "parking.delivery");
		if ((delivery === DeliveryMode.Broadcast) !== (instanceId !== undefined))
			throw new InvalidFlumeConfigurationError({
				field: "parking.instanceId",
				requirement: "present exactly for broadcast parking",
			});
		if (instanceId !== undefined && !isInstanceId(instanceId))
			throw new InvalidFlumeConfigurationError({
				field: "parking.instanceId",
				requirement: INSTANCE_ID_FORM,
			});
		this.topic = topic;
		this.namespace = namespace;
		this.subscription = subscription;
		this.delivery = delivery;
		this.instanceId = instanceId;
		this.identity = JSON.stringify([
			"parking",
			topic.name,
			namespace,
			subscription,
			delivery,
			instanceId,
		]);
		Object.freeze(this);
	}

	key(): string {
		return this.identity;
	}

	equals(other: ParkingAddress): boolean {
		return this.key() === other.key();
	}
}
