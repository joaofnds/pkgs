import { validateAddressPart } from "./address-part";
import { DeliveryMode, validateDeliveryMode } from "./delivery-mode";
import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export interface ParkingAddress {
	readonly namespace?: string;
	readonly subscription: string;
	readonly delivery: DeliveryMode;
	readonly instanceId?: string;
}

export function validateParkingRole(
	delivery: DeliveryMode,
	instanceId?: string,
): void {
	validateDeliveryMode(delivery);
	if ((delivery === DeliveryMode.Broadcast) !== (instanceId !== undefined)) {
		throw new InvalidFlumeConfigurationError(
			"parking.instanceId",
			"present exactly for broadcast parking",
		);
	}
}

export class Topic {
	private readonly identity: string;
	readonly parking?: ParkingAddress;

	constructor(
		readonly name: string,
		parking?: ParkingAddress,
	) {
		validateAddressPart(name, "topic");
		if (parking !== undefined) {
			const { namespace, subscription, delivery, instanceId } = parking;
			validateAddressPart(subscription, "parking.subscription");
			if (namespace !== undefined) {
				validateAddressPart(namespace, "parking.namespace");
			}
			validateParkingRole(delivery, instanceId);
			if (instanceId !== undefined) {
				validateAddressPart(instanceId, "parking.instanceId");
			}
			this.parking = Object.freeze({
				namespace,
				subscription,
				delivery,
				instanceId,
			});
		}
		const address = this.parking;
		this.identity =
			address === undefined
				? JSON.stringify(["live", this.name])
				: JSON.stringify([
						"parking",
						this.name,
						address.namespace,
						address.subscription,
						address.delivery,
						address.instanceId,
					]);
		Object.freeze(this);
	}

	key(): string {
		return this.identity;
	}

	equals(other: Topic): boolean {
		return this.key() === other.key();
	}
}
