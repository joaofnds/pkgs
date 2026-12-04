import { Envelope } from "../domain/envelope";
import { EventId } from "../domain/event-id";
import { MAX_PAYLOAD_BYTES, validateFrameSize } from "../domain/frame-limits";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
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
import { GuardedProbe, PublishFailure } from "./guarded-probe";
import { PublishWindow } from "./publish-window";

export interface PublishOptions {
	readonly id?: string;
}

export const DEFAULT_PUBLISH_DEADLINE_MS = 5_000;
export const MIN_PUBLISH_DEADLINE_MS = 100;
export const MAX_PUBLISH_DEADLINE_MS = 10_000;

export class Dispatcher {
	private readonly probe: GuardedProbe;
	private readonly producer: string;
	private readonly encodePayload?: Codec["encodeInto"];
	private readonly publishDeadlineMs: number;
	private readonly window: PublishWindow;

	constructor(
		private readonly publisher: Publisher,
		codec: Codec,
		private readonly clock: Clock,
		private readonly random: Random,
		probe: Probe,
		options: {
			producer: string;
			publishDeadlineMs?: number;
		},
	) {
		EventId.validatePart(options.producer, "producer");
		this.producer = options.producer;
		this.publishDeadlineMs = publishDeadline(options.publishDeadlineMs);
		this.encodePayload = codec.encodeInto?.bind(codec);
		this.window = new PublishWindow();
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
		topic.requirePublishable();
		const deadline = new Deadline(this.clock, this.publishDeadlineMs);
		const id = new EventId({
			producer: this.producer,
			value: options.id ?? this.random.id(),
		});
		const bytes = Envelope.encode(
			{ id, dispatchedAt: this.clock.now() },
			capacity,
			writePayload,
		);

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
			await this.confirmedBy(sending, id, deadline);
		} catch (error) {
			const failure = publishFailure(error, id);
			this.probe.publishFailed(topic, failure);
			throw failure;
		}
		this.probe.published(topic);
	}

	private confirmedBy(
		sending: Promise<void>,
		id: EventId,
		deadline: Deadline,
	): Promise<void> {
		return new Promise((resolve, reject) => {
			const cancelTimer = deadline.onExpiry(() =>
				reject(new PublishUnknownError("deadline", id)),
			);
			sending.then(
				() => {
					cancelTimer();
					resolve();
				},
				(error: unknown) => {
					cancelTimer();
					reject(error);
				},
			);
		});
	}
}

function publishFailure(error: unknown, id: EventId): PublishFailure {
	if (
		error instanceof PublishRefusedError ||
		error instanceof PublishRejectedError ||
		error instanceof PublishUnknownError
	)
		return error;

	return new PublishUnknownError(error, id);
}

function publishDeadline(input: number | undefined): number {
	const deadline = input === undefined ? DEFAULT_PUBLISH_DEADLINE_MS : input;
	if (
		!Number.isSafeInteger(deadline) ||
		deadline < MIN_PUBLISH_DEADLINE_MS ||
		deadline > MAX_PUBLISH_DEADLINE_MS
	)
		throw new InvalidFlumeConfigurationError(
			"publishDeadlineMs",
			`an integer from ${MIN_PUBLISH_DEADLINE_MS} through ${MAX_PUBLISH_DEADLINE_MS} ms`,
		);

	return deadline;
}
