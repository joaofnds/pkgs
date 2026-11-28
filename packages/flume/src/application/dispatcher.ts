import { EventId } from "../domain/event-id";
import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	validateFrameSize,
} from "../domain/frame-limits";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { Topic } from "../domain/topic";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { Probe } from "../ports/probe";
import { Publisher } from "../ports/publisher";
import { Envelope } from "./envelope";
import { GuardedProbe } from "./guarded-probe";
import { PublishAdmissionError } from "./publish-admission-error";

const DEFAULT_MAX_PUBLISH_COUNT = 64;
const DEFAULT_MAX_PUBLISH_BYTES = 2 * 1024 * 1024;
const MAX_PUBLISH_COUNT = 128;
const MAX_PUBLISH_BYTES = 4 * 1024 * 1024;
const RESERVED_TOPIC_SYNTAX = /[*>]|:dead:|(?:^|[.:])redriv(?:e|en)(?:[.:]|$)/;

export interface PublishOptions {
	readonly id?: string;
}

export interface PublishAdmission {
	readonly maxCount?: number;
	readonly maxBytes?: number;
}

export class Dispatcher {
	private readonly probe: GuardedProbe;
	private readonly producer: string;
	private readonly encodePayload?: Codec["encodeInto"];
	private readonly createEventId: () => string;
	private readonly maxCount: number;
	private readonly maxBytes: number;
	private pendingCount = 0;
	private pendingBytes = 0;

	constructor(
		private readonly publisher: Publisher,
		codec: Codec,
		private readonly clock: Clock,
		probe: Probe,
		options: {
			producer: string;
			admission?: PublishAdmission;
			createEventId?: () => string;
		},
	) {
		EventId.validatePart(options.producer, "producer");
		this.producer = options.producer;
		this.encodePayload = codec.encodeInto?.bind(codec);
		this.createEventId = options.createEventId ?? (() => crypto.randomUUID());
		this.maxCount = options.admission?.maxCount ?? DEFAULT_MAX_PUBLISH_COUNT;
		this.maxBytes = options.admission?.maxBytes ?? DEFAULT_MAX_PUBLISH_BYTES;
		if (
			!Number.isSafeInteger(this.maxCount) ||
			this.maxCount < 1 ||
			this.maxCount > MAX_PUBLISH_COUNT
		) {
			throw new InvalidFlumeConfigurationError(
				"admission.maxCount",
				`an integer in 1..${MAX_PUBLISH_COUNT}`,
			);
		}
		if (
			!Number.isSafeInteger(this.maxBytes) ||
			this.maxBytes < MAX_LIVE_FRAME_BYTES ||
			this.maxBytes > MAX_PUBLISH_BYTES
		) {
			throw new InvalidFlumeConfigurationError(
				"admission.maxBytes",
				`an integer in ${MAX_LIVE_FRAME_BYTES}..${MAX_PUBLISH_BYTES}`,
			);
		}
		this.probe = new GuardedProbe(probe);
	}

	async dispatch(
		topic: Topic,
		payload: unknown,
		options: PublishOptions = {},
	): Promise<void> {
		const encode = this.encodePayload;
		if (encode === undefined) {
			throw new InvalidFlumeConfigurationError(
				"codec.encodeInto",
				"provided for emit; use emitEncoded with a decode-only codec",
			);
		}
		return this.publish(topic, options, MAX_PAYLOAD_BYTES, (destination) =>
			encode(payload, destination),
		);
	}

	async dispatchEncoded(
		topic: Topic,
		payload: Bytes,
		options: PublishOptions = {},
	): Promise<void> {
		validateFrameSize(payload, MAX_PAYLOAD_BYTES);
		return this.publish(topic, options, payload.byteLength, (destination) => {
			destination.set(payload);
			return payload.byteLength;
		});
	}

	private async publish(
		topic: Topic,
		options: PublishOptions,
		capacity: number,
		writePayload: (destination: Bytes) => number,
	): Promise<void> {
		if (topic.parking !== undefined) {
			throw new InvalidFlumeConfigurationError(
				"topic",
				"a live publish destination",
			);
		}
		if (RESERVED_TOPIC_SYNTAX.test(topic.name)) {
			throw new InvalidFlumeConfigurationError(
				"topic",
				"free of wildcard and reserved routing syntax",
			);
		}
		const reserved = capacity + MAX_LIVE_FRAME_BYTES - MAX_PAYLOAD_BYTES;
		if (
			this.pendingCount >= this.maxCount ||
			this.pendingBytes + reserved > this.maxBytes
		) {
			throw new PublishAdmissionError();
		}
		this.pendingCount++;
		this.pendingBytes += reserved;
		try {
			const bytes = Envelope.encode(
				{
					id: new EventId({
						producer: this.producer,
						value: options.id ?? this.createEventId(),
					}),
					dispatchedAt: this.clock.now(),
				},
				capacity,
				writePayload,
			);
			await this.send(topic, bytes);
		} finally {
			this.pendingCount--;
			this.pendingBytes -= reserved;
		}
	}

	private async send(topic: Topic, bytes: Bytes): Promise<void> {
		try {
			await this.publisher.publish(topic, bytes);
		} catch (error) {
			this.probe.dispatchFailed(topic, error);
			throw error;
		}
		this.probe.dispatched(topic);
	}
}
