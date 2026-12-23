import { PayloadTooLargeError } from "../codec/payload-too-large-error";
import { Envelope } from "../domain/envelope";
import { EventId } from "../domain/event-id";
import { MAX_PAYLOAD_BYTES } from "../domain/frame-limits";
import { FrameTooLargeError } from "../domain/frame-too-large-error";
import { InvalidEnvelopeError } from "../domain/invalid-envelope-error";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { Topic } from "../domain/topic";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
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

export interface DispatcherOptions {
	readonly publisher: Publisher;
	readonly topics: DeclaredTopics;
	readonly codec: Codec;
	readonly clock: Clock;
	readonly random: Random;
	readonly probe: GuardedProbe;
	readonly producer: string;
	readonly publishDeadlineMs: number;
}

interface Sending {
	readonly topic: Topic;
	readonly id: EventId;
	readonly frame: Bytes;
	readonly deadline: Deadline;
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
	private readonly window = new PublishWindow();
	private readonly payloadBuffer = new Uint8Array(MAX_PAYLOAD_BYTES);

	constructor(props: DispatcherOptions) {
		this.publisher = props.publisher;
		this.topics = props.topics;
		this.clock = props.clock;
		this.random = props.random;
		this.producer = props.producer;
		this.probe = props.probe;
		this.publishDeadlineMs = props.publishDeadlineMs;
		this.encodePayload = props.codec.encodeInto?.bind(props.codec);
	}

	async dispatch(
		topic: Topic,
		payload: unknown,
		options: PublishOptions = {},
	): Promise<void> {
		const encode = this.encodePayload;
		if (encode === undefined)
			throw new InvalidFlumeConfigurationError({
				field: "codec.encodeInto",
				requirement:
					"provided for emit; use emitEncoded with a decode-only codec",
			});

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
			const unread = () => new PublishRefusedError("record-unavailable", id);

			if (!this.topics.declared(topic))
				await this.within(this.topics.confirm(topic, id), deadline, unread);

			if (this.topics.caps(topic))
				await this.within(this.topics.admit(topic, id), deadline, unread);

			await this.send({ topic, id, frame, deadline });
		} catch (cause) {
			if (!isPublishFailure(cause)) throw cause;

			const failure = await this.explained(topic, cause, deadline);

			this.probe.publishFailed(topic, failure);

			throw failure;
		}

		this.probe.published(topic);
	}

	private frame(id: EventId, encodePayload: () => Bytes): Bytes {
		try {
			return Envelope.encode(
				{ id, dispatchedAt: this.clock.now() },
				encodePayload(),
			);
		} catch (cause) {
			if (
				cause instanceof PayloadTooLargeError ||
				cause instanceof FrameTooLargeError
			)
				throw new PublishRejectedError("frame-too-large", id, cause);

			throw cause;
		}
	}

	private async send({ topic, id, frame, deadline }: Sending): Promise<void> {
		try {
			const reservation = await this.window.admit(
				frame.byteLength,
				id,
				deadline,
			);
			const sending = Promise.try(() =>
				this.publisher.publish(topic, frame, id),
			);
			const release = () => reservation.release();

			sending.then(release, release);

			await this.within(
				sending,
				deadline,
				() => new PublishUnknownError("deadline", id),
			);
		} catch (cause) {
			if (isPublishFailure(cause)) throw cause;

			throw new PublishUnknownError("unclassified", id, cause);
		}
	}

	/** The failure to report, which for a lost topic is `retired` when its record entry says a retire removed it. */
	private async explained(
		topic: Topic,
		failure: PublishFailure,
		deadline: Deadline,
	): Promise<PublishFailure> {
		if (!(failure instanceof PublishRejectedError) || failure.reason !== "lost")
			return failure;

		return this.within(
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
