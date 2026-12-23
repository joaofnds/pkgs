import { PayloadTooLargeError } from "../codec/payload-too-large-error";
import { Envelope } from "../domain/envelope";
import { EventId } from "../domain/event-id";
import { MAX_PAYLOAD_BYTES, validateFrameSize } from "../domain/frame-limits";
import { FrameTooLargeError } from "../domain/frame-too-large-error";
import { InvalidEnvelopeError } from "../domain/invalid-envelope-error";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { validateName } from "../domain/name";
import { Topic } from "../domain/topic";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { Probe } from "../ports/probe";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { PublishRejectedError } from "../ports/publish-rejected-error";
import { PublishUnknownError } from "../ports/publish-unknown-error";
import { Publisher } from "../ports/publisher";
import { Random } from "../ports/random";
import { Deadline } from "./deadline";
import { DeclaredTopics } from "./declared-topics";
import { GuardedProbe, PublishFailure } from "./guarded-probe";
import { PublishWindow } from "./publish-window";

export interface PublishOptions {
	readonly id?: string;
}

export const DEFAULT_PUBLISH_DEADLINE_MS = 5_000;
export const MIN_PUBLISH_DEADLINE_MS = 100;
export const MAX_PUBLISH_DEADLINE_MS = 10_000;

export interface DispatcherOptions {
	readonly publisher: Publisher;
	readonly topics: DeclaredTopics;
	readonly codec: Codec;
	readonly clock: Clock;
	readonly random: Random;
	readonly probe: Probe;
	readonly producer: string;
	readonly publishDeadlineMs?: number;
}

export class Dispatcher {
	private readonly publisher: Publisher;
	private readonly topics: DeclaredTopics;
	private readonly clock: Clock;
	private readonly random: Random;
	private readonly probe: GuardedProbe;
	private readonly producer: string;
	private readonly encodePayload?: Codec["encodeInto"];
	private readonly publishDeadlineMs: number;
	private readonly window: PublishWindow;
	private readonly payloadBuffer = new Uint8Array(MAX_PAYLOAD_BYTES);

	constructor(props: DispatcherOptions) {
		validateName(props.producer, "namespace");
		this.publisher = props.publisher;
		this.topics = props.topics;
		this.clock = props.clock;
		this.random = props.random;
		this.producer = props.producer;
		this.publishDeadlineMs = publishDeadline(props.publishDeadlineMs);
		this.encodePayload = props.codec.encodeInto?.bind(props.codec);
		this.window = new PublishWindow();
		this.probe = new GuardedProbe(props.probe);
	}

	async dispatch(
		topic: Topic,
		payload: unknown,
		options: PublishOptions = {},
	): Promise<void> {
		const encode = this.encodePayload;
		if (encode === undefined) {
			throw new InvalidFlumeConfigurationError({
				field: "codec.encodeInto",
				requirement:
					"provided for emit; use emitEncoded with a decode-only codec",
			});
		}

		return this.publish(topic, options, () => {
			const written = encode(payload, this.payloadBuffer);
			if (
				!Number.isSafeInteger(written) ||
				written < 0 ||
				written > this.payloadBuffer.byteLength
			)
				throw new InvalidEnvelopeError("payload length");

			return this.payloadBuffer.subarray(0, written);
		});
	}

	async dispatchEncoded(
		topic: Topic,
		payload: Bytes,
		options: PublishOptions = {},
	): Promise<void> {
		return this.publish(topic, options, () => payload);
	}

	private async publish(
		topic: Topic,
		options: PublishOptions,
		encodePayload: () => Bytes,
	): Promise<void> {
		const deadline = new Deadline(this.clock, this.publishDeadlineMs);
		const id = new EventId({
			producer: this.producer,
			value: options.id ?? this.random.id(),
		});

		try {
			const frame = this.frame(id, encodePayload);

			if (!this.topics.declared(topic))
				await this.within(
					this.topics.confirm(topic, id),
					deadline,
					() => new PublishRefusedError("record-unavailable", id),
				);
			if (this.topics.caps(topic))
				await this.within(
					this.topics.admit(topic, id),
					deadline,
					() => new PublishRefusedError("record-unavailable", id),
				);

			await this.send(topic, id, frame, deadline).catch((failure: unknown) =>
				this.explained(topic, failure, deadline),
			);
		} catch (error) {
			if (!isPublishFailure(error)) throw error;

			this.probe.publishFailed(topic, error);
			throw error;
		}
		this.probe.published(topic);
	}

	private frame(id: EventId, encodePayload: () => Bytes): Bytes {
		let payload: Bytes;
		try {
			payload = encodePayload();
			validateFrameSize(payload, MAX_PAYLOAD_BYTES);
		} catch (error) {
			if (
				error instanceof PayloadTooLargeError ||
				error instanceof FrameTooLargeError
			)
				throw new PublishRejectedError("frame-too-large", id, error);

			throw error;
		}

		return Envelope.encode({ id, dispatchedAt: this.clock.now() }, payload);
	}

	private async send(
		topic: Topic,
		id: EventId,
		bytes: Bytes,
		deadline: Deadline,
	): Promise<void> {
		try {
			const reservation = await this.window.admit(
				bytes.byteLength,
				id,
				deadline,
			);
			const sending = Promise.try(() =>
				this.publisher.publish(topic, bytes, id),
			);

			sending.then(
				() => reservation.release(),
				() => reservation.release(),
			);
			await this.within(
				sending,
				deadline,
				() => new PublishUnknownError("deadline", id),
			);
		} catch (error) {
			throw publishFailure(error, id);
		}
	}

	private async explained(
		topic: Topic,
		failure: unknown,
		deadline: Deadline,
	): Promise<never> {
		if (!(failure instanceof PublishRejectedError) || failure.reason !== "lost")
			throw failure;

		throw await this.within(
			this.topics.explainLoss(topic, failure),
			deadline,
			() => failure,
		);
	}

	private within<T>(
		operation: Promise<T>,
		deadline: Deadline,
		expired: () => PublishFailure,
	): Promise<T> {
		return new Promise((resolve, reject) => {
			const cancelTimer = deadline.onExpiry(() => reject(expired()));
			operation.then(
				(value) => {
					cancelTimer();
					resolve(value);
				},
				(error: unknown) => {
					cancelTimer();
					reject(error);
				},
			);
		});
	}
}

function isPublishFailure(error: unknown): error is PublishFailure {
	return (
		error instanceof PublishRefusedError ||
		error instanceof PublishRejectedError ||
		error instanceof PublishUnknownError
	);
}

function publishFailure(error: unknown, id: EventId): PublishFailure {
	if (isPublishFailure(error)) return error;

	return new PublishUnknownError("unclassified", id, error);
}

export function publishDeadline(input: number | undefined): number {
	const deadline = input === undefined ? DEFAULT_PUBLISH_DEADLINE_MS : input;
	if (
		!Number.isSafeInteger(deadline) ||
		deadline < MIN_PUBLISH_DEADLINE_MS ||
		deadline > MAX_PUBLISH_DEADLINE_MS
	)
		throw new InvalidFlumeConfigurationError({
			field: "publishDeadlineMs",
			requirement: `an integer from ${MIN_PUBLISH_DEADLINE_MS} through ${MAX_PUBLISH_DEADLINE_MS} ms`,
		});

	return deadline;
}
