import {
	DEFAULT_TOPOLOGY_GENERATION,
	DeliveryMode,
	encodeAddressPart,
	ParkingAddress,
	Subscription,
	Topic,
	validateParkingRole,
} from "@joaofnds/flume";

export function streamFor(
	topic: Topic,
	generation = DEFAULT_TOPOLOGY_GENERATION,
): string {
	return new RedisAddresses(generation).stream(topic);
}

export class RedisAddresses {
	private readonly prefix: string;
	readonly aclPattern: string;
	readonly seal: string;
	readonly membershipRevision: string;

	constructor(generation: string) {
		this.prefix = `flume:${encodeAddressPart(generation)}`;
		this.aclPattern = `~${this.prefix}:*`;
		this.seal = `${this.prefix}:manifest`;
		this.membershipRevision = `${this.prefix}:membership-revision`;
	}

	stream(topic: Topic): string {
		return `${this.prefix}:${this.streamAddress(topic)}`;
	}

	parkingState(parking: Topic): string {
		if (!parking.parking)
			throw new TypeError("Parking authority requires a registered member");
		return `${this.prefix}:park-state:${this.streamAddress(parking)}`;
	}

	replay(parking: Topic): string {
		if (!parking.parking)
			throw new TypeError("Replay requires a member parking address");
		return `${this.prefix}:replay:${encodeAddressPart(parking.name)}:${this.subscriptionAddress(parking.parking)}`;
	}

	group(
		sub: Pick<Subscription, "topic" | "namespace" | "name" | "delivery">,
		instanceId: string,
	): string {
		const subscription = this.subscriptionAddress({
			namespace: sub.namespace,
			subscription: sub.name,
			delivery: sub.delivery,
			instanceId:
				sub.delivery === DeliveryMode.Broadcast ? instanceId : undefined,
		});
		return `${this.prefix}:group:${this.streamAddress(sub.topic)}:${subscription}`;
	}

	claimKey(issuanceId: string): string {
		return `${this.prefix}:claim:${encodeAddressPart(issuanceId)}`;
	}
	issuedKey(issuanceId: string): string {
		return `${this.prefix}:issuance:${encodeAddressPart(issuanceId)}`;
	}
	activeGrantKey(group: string): string {
		return `${this.prefix}:active-grant:${group}`;
	}
	principalKey(principal: string): string {
		return `${this.prefix}:principal:${encodeAddressPart(principal)}`;
	}

	routeKey(stream: string): string {
		return `${this.prefix}:route:${stream}`;
	}

	specificationKey(group: string): string {
		return `${this.prefix}:subscription:${group}`;
	}

	private streamAddress(topic: Topic): string {
		const name = encodeAddressPart(topic.name);
		return topic.parking === undefined
			? `live:${name}`
			: `parking:${name}:${this.subscriptionAddress(topic.parking)}`;
	}

	private subscriptionAddress(address: ParkingAddress): string {
		validateParkingRole(address.delivery, address.instanceId);
		return [
			address.delivery,
			address.namespace === undefined
				? ""
				: encodeAddressPart(address.namespace),
			encodeAddressPart(address.subscription),
			address.instanceId === undefined
				? ""
				: encodeAddressPart(address.instanceId),
		].join(":");
	}
}
