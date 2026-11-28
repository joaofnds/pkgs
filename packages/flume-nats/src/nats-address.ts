import {
	DEFAULT_TOPOLOGY_GENERATION,
	DeliveryMode,
	encodeAddressPart,
	InvalidFlumeConfigurationError,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	ManifestSubscription,
	Subscription,
	Topic,
	validateDeliveryMode,
	validateParkingRole,
} from "@joaofnds/flume";

export interface StreamAddress {
	readonly name: string;
}

export function expectedStreamHeaderBytes(stream: StreamAddress): number {
	return Buffer.byteLength(
		`NATS/1.0\r\nNats-Expected-Stream: ${stream.name}\r\n\r\n`,
	);
}

/** The server counts headers and body together against max_msg_size. */
export function streamFrameBytes(topic: Topic, stream: StreamAddress): number {
	const bodyBytes =
		topic.parking === undefined
			? MAX_LIVE_FRAME_BYTES
			: MAX_PARKING_FRAME_BYTES;
	// Parking writes fence the exact previous sequence and carry the durable decision ID.
	const parkingHeaders = topic.parking
		? Buffer.byteLength(
				"Flume-Park-Id: " +
					"a".repeat(64) +
					"\r\nNats-Expected-Last-Sequence: " +
					Number.MAX_SAFE_INTEGER +
					"\r\n",
			)
		: 0;
	return bodyBytes + expectedStreamHeaderBytes(stream) + parkingHeaders;
}

export interface TopicAddress {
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

export const replayHeader = "Flume-Replay-Id";
export function replayFrameBytes(stream: StreamAddress): number {
	return (
		MAX_LIVE_FRAME_BYTES +
		expectedStreamHeaderBytes(stream) +
		Buffer.byteLength(`${replayHeader}: `) +
		64 +
		2
	);
}

export function addressFor(
	topic: Topic,
	generation = DEFAULT_TOPOLOGY_GENERATION,
	replay?: "replay" | "control",
): TopicAddress {
	if (replay && topic.parking === undefined)
		throw new InvalidFlumeConfigurationError(
			"nats.replay",
			"a registered parking member",
		);
	const role = replay ?? (topic.parking === undefined ? "live" : "parking");
	const subject = bounded(
		[
			"flume_v3",
			encodeAddressPart(generation),
			role,
			...topicParts(topic),
		].join("."),
		"nats.subject",
		MAX_SUBJECT_BYTES,
	);
	// "~" occurs in no base64url token. Replacing the delimiters is injective
	// and preserves the exact subject's byte bound in the stream name.
	return { stream: { name: subject.replaceAll(".", "~") }, subject };
}

export function natsReplayAddress(
	member: ManifestSubscription,
	generation: string,
): ConsumerAddress {
	const { durable } = durableAddressFor(member, generation, member.instanceId);
	return {
		...addressFor(member.parking, generation, "replay"),
		topic: member.topic,
		durable,
		instanceId: member.instanceId,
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
	const instanceId =
		sub.delivery === DeliveryMode.Broadcast ? configuredInstanceId : undefined;
	const address = durableAddressFor(sub, generation, instanceId);
	if (sub.topic.parking === undefined)
		addressFor(sub.parkingTopic(instanceId), generation);
	return address;
}

export function durableAddressFor(
	sub: Pick<Subscription, "topic" | "name" | "namespace" | "delivery">,
	generation: string,
	instanceId: string | undefined,
): ConsumerAddress {
	validateDeliveryMode(sub.delivery);
	validateParkingRole(sub.delivery, instanceId);
	const address = addressFor(sub.topic, generation);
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

	return { ...address, topic: sub.topic, durable, instanceId };
}
