import {
	DEFAULT_TOPOLOGY_GENERATION,
	DeliveryMode,
	encodeAddressPart,
	InvalidFlumeConfigurationError,
	Subscription,
	Topic,
	validateDeliveryMode,
	validateParkingRole,
} from "@joaofnds/flume";

type StreamRole = "live" | "parking";

export interface StreamAddress {
	readonly name: string;
	readonly subjectPrefix: string;
}

interface TopicAddress {
	readonly stream: StreamAddress;
	readonly subject: string;
}

export interface ConsumerAddress extends TopicAddress {
	readonly topic: Topic;
	readonly durable: string;
	readonly instanceId?: string;
}

const MAX_JETSTREAM_NAME_BYTES = 255;
const MAX_SUBJECT_BYTES = 255;

function bounded(value: string, field: string, maximum: number): string {
	// The final names are ASCII, so character and byte lengths coincide.
	if (value.length > maximum) {
		throw new InvalidFlumeConfigurationError(field, `at most ${maximum} bytes`);
	}
	return value;
}

export function streamFor(
	generation = DEFAULT_TOPOLOGY_GENERATION,
	role: StreamRole = "live",
): StreamAddress {
	if (role !== "live" && role !== "parking") {
		throw new InvalidFlumeConfigurationError(
			"nats.stream.role",
			"live or parking",
		);
	}
	const token = encodeAddressPart(generation);
	return {
		name: bounded(
			`flume_${role}_${token}`,
			"nats.stream",
			MAX_JETSTREAM_NAME_BYTES,
		),
		subjectPrefix: `flume_v2.${token}.${role}`,
	};
}

function namespaceParts(namespace: string | undefined): string[] {
	return namespace === undefined
		? ["default"]
		: ["named", encodeAddressPart(namespace)];
}

function topicParts(topic: Topic): string[] {
	const name = encodeAddressPart(topic.name);
	const parking = topic.parking;
	if (parking === undefined) return [name];
	validateParkingRole(parking.delivery, parking.instanceId);

	return [
		name,
		...namespaceParts(parking.namespace),
		encodeAddressPart(parking.subscription),
		parking.delivery,
		...(parking.instanceId === undefined
			? []
			: [encodeAddressPart(parking.instanceId)]),
	];
}

export function addressFor(topic: Topic, generation: string): TopicAddress {
	const stream = streamFor(
		generation,
		topic.parking === undefined ? "live" : "parking",
	);
	return {
		stream,
		subject: bounded(
			[stream.subjectPrefix, ...topicParts(topic)].join("."),
			"nats.subject",
			MAX_SUBJECT_BYTES,
		),
	};
}

export function subjectFor(
	topic: Topic,
	generation = DEFAULT_TOPOLOGY_GENERATION,
): string {
	return addressFor(topic, generation).subject;
}

export function consumerAddressFor(
	sub: Subscription,
	generation: string,
	configuredInstanceId: string,
): ConsumerAddress {
	validateDeliveryMode(sub.delivery);
	const address = addressFor(sub.topic, generation);
	const instanceId =
		sub.delivery === DeliveryMode.Broadcast ? configuredInstanceId : undefined;
	const parts = [
		...topicParts(sub.topic),
		...namespaceParts(sub.namespace),
		encodeAddressPart(sub.name),
		...(instanceId === undefined ? [] : [encodeAddressPart(instanceId)]),
	];
	// Length prefixes preserve field boundaries even when tokens contain underscores.
	const durable = bounded(
		`${sub.delivery}_${parts.map((part) => `${part.length}_${part}`).join("_")}`,
		"nats.durable",
		MAX_JETSTREAM_NAME_BYTES,
	);
	if (sub.topic.parking === undefined) {
		addressFor(sub.parkingTopic(instanceId), generation);
	}

	return { ...address, topic: sub.topic, durable, instanceId };
}
