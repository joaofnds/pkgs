import { Envelope } from "../domain/envelope";
import { EventId } from "../domain/event-id";
import { MAX_PAYLOAD_BYTES } from "../domain/frame-limits";
import { FrameTooLargeError } from "../domain/frame-too-large-error";
import { InvalidEnvelopeError } from "../domain/invalid-envelope-error";
import { isIntegerWithin } from "../domain/is-integer-within";
import { Topic } from "../domain/topic";
import { Deadline } from "../mechanism/deadline";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { EmittedEvent } from "../ports/emitted-event";
import { PayloadTooLargeError } from "../ports/payload-too-large-error";
import { isPublishFailure, PublishFailure } from "../ports/publish-failure";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { PublishRejectedError } from "../ports/publish-rejected-error";
import { PublishUnknownError } from "../ports/publish-unknown-error";
import { Publisher } from "../ports/publisher";
import { Random } from "../ports/random";
import { DeclaredTopics } from "./declared-topics";
import { GuardedProbe } from "./guarded-probe";
import { OutageBuffer } from "./outage-buffer";
import { publishId, PublishOptions } from "./publish-options";
import { PublishWindow } from "./publish-window";

export interface DispatcherOptions {
	readonly publisher: Publisher;
	readonly topics: DeclaredTopics;
	readonly codec: Codec;
	readonly clock: Clock;
	readonly random: Random;
	readonly probe: GuardedProbe;
	readonly producer: string;
	readonly publishDeadlineMs: number;
	readonly outageBuffer: OutageBuffer;
}

interface Sending {
	readonly event: EmittedEvent;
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
	private readonly codec: Codec;
	private readonly publishDeadlineMs: number;
	private readonly outageBuffer: OutageBuffer;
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
		this.outageBuffer = props.outageBuffer;
		this.codec = props.codec;
	}

	dispatch(
		topic: Topic,
		payload: unknown,
		options: PublishOptions = {},
	): Promise<string> {
		return this.publish(topic, options, () => {
			const written = this.codec.encodeInto(payload, this.payloadBuffer);
			if (!isIntegerWithin(written, 0, this.payloadBuffer.byteLength)) {
				throw new InvalidEnvelopeError("payload length");
			}

			return this.payloadBuffer.subarray(0, written);
		});
	}

	dispatchEncoded(
		topic: Topic,
		payload: Bytes,
		options: PublishOptions = {},
	): Promise<string> {
		return this.publish(topic, options, () => payload);
	}

	private async publish(
		topic: Topic,
		options: PublishOptions,
		encodePayload: () => Bytes,
	): Promise<string> {
		const deadline = new Deadline(this.clock, this.publishDeadlineMs);
		const event: EmittedEvent = {
			topic,
			eventId: new EventId({
				producer: this.producer,
				value: publishId(options, this.random),
			}),
		};

		try {
			const frame = this.frame(event, encodePayload);

			await this.store({ event, frame, deadline });
		} catch (failure) {
			if (isPublishFailure(failure)) this.probe.publishFailed(topic, failure);

			throw failure;
		}

		this.probe.published(topic);

		return event.eventId.value;
	}

	private async store(sending: Sending): Promise<void> {
		try {
			await this.outageBuffer.track(this.attempt(sending));
		} catch (failure) {
			if (!isPublishFailure(failure)) throw failure;

			await this.outageBuffer.hold({
				event: sending.event,
				bytes: sending.frame.byteLength,
				failure,
				resend: (hold) =>
					this.attempt({
						...sending,
						deadline: new Deadline(
							this.clock,
							Math.min(this.publishDeadlineMs, hold.remainingMs),
						),
					}),
			});
		}
	}

	private async attempt(sending: Sending): Promise<void> {
		const { event, deadline } = sending;
		const unread = () => {
			throw new PublishRefusedError("record-unavailable", event);
		};

		try {
			if (!this.topics.has(event.topic)) {
				await this.within(this.topics.confirm(event), deadline, unread);
			}

			if (this.topics.caps(event.topic)) {
				await this.within(this.topics.admit(event), deadline, unread);
			}

			await this.send(sending);
		} catch (cause) {
			if (!isPublishFailure(cause)) throw cause;

			throw await this.explained(event, cause, deadline);
		}
	}

	private frame(event: EmittedEvent, encodePayload: () => Bytes): Bytes {
		try {
			return new Envelope({
				id: event.eventId,
				dispatchedAt: this.clock.now(),
				payload: encodePayload(),
			}).toBytes();
		} catch (cause) {
			if (
				cause instanceof PayloadTooLargeError ||
				cause instanceof FrameTooLargeError
			) {
				throw new PublishRejectedError("frame-too-large", event, cause);
			}

			throw cause;
		}
	}

	private async send({ event, frame, deadline }: Sending): Promise<void> {
		try {
			const reservation = await this.window.admit(
				frame.byteLength,
				event,
				deadline,
			);
			const sending = Promise.try(() =>
				this.publisher.publish(event.topic, frame, event.eventId),
			);
			const release = () => reservation.release();

			sending.then(release, release);

			await this.within(sending, deadline, () => {
				throw new PublishUnknownError("deadline", event);
			});
		} catch (cause) {
			if (isPublishFailure(cause)) throw cause;

			throw new PublishUnknownError("unclassified", event, cause);
		}
	}

	private async explained(
		event: EmittedEvent,
		failure: PublishFailure,
		deadline: Deadline,
	): Promise<PublishFailure> {
		if (
			!(failure instanceof PublishRejectedError) ||
			failure.reason !== "lost"
		) {
			return failure;
		}

		return this.within<PublishFailure>(
			this.topics.explainLoss(event, failure),
			deadline,
			() => failure,
		);
	}

	private within<T>(
		operation: Promise<T>,
		deadline: Deadline,
		expired: () => T,
	): Promise<T> {
		return new Promise((resolve, reject) => {
			const cancelTimer = deadline.onExpiry(() =>
				resolve(Promise.try(expired)),
			);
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
