import { EventId } from "../domain/event-id";
import { MAX_PAYLOAD_BYTES, validateFrameSize } from "../domain/frame-limits";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { Topic } from "../domain/topic";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { Probe } from "../ports/probe";
import { PublishOutcomeError } from "../ports/publish-outcome-error";
import {
	PublishReservation,
	PublishWindow,
	PublishWindowOptions,
} from "../ports/publish-window";
import { Publisher } from "../ports/publisher";
import { Envelope } from "./envelope";
import { MAX_ENCODING_OVERHEAD } from "./envelope-format";
import { GuardedProbe } from "./guarded-probe";

const RESERVED_TOPIC_SYNTAX = /[*>]|:dead:|(?:^|[.:])redriv(?:e|en)(?:[.:]|$)/;

export interface PublishOptions {
	readonly id?: string;
}

export type PublishAdmission = Pick<
	PublishWindowOptions,
	"maxCount" | "maxBytes"
>;

export class Dispatcher {
	private readonly probe: GuardedProbe;
	private readonly producer: string;
	private readonly encodePayload?: Codec["encodeInto"];
	private readonly createEventId: () => string;
	private readonly window: PublishWindow;
	private readonly sharedWindow?: PublishWindow;
	private readonly localLimit?: PublishWindow;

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
		this.sharedWindow = publisher.publishWindow;
		this.window =
			this.sharedWindow ?? PublishWindow.forDispatcher(options.admission);
		if (this.sharedWindow && options.admission !== undefined)
			this.localLimit = PublishWindow.forDispatcher(options.admission);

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
		const reserved = capacity + MAX_ENCODING_OVERHEAD;
		const local = this.localLimit?.stage(reserved);
		let staged: PublishReservation | undefined;
		try {
			staged = this.window.stage(reserved);
			const id = new EventId({
				producer: this.producer,
				value: options.id ?? this.createEventId(),
			});
			const bytes = Envelope.encode(
				{
					id,
					dispatchedAt: this.clock.now(),
				},
				capacity,
				writePayload,
			);
			await this.send(topic, bytes, id, staged);
		} finally {
			staged?.release();
			local?.release();
		}
	}

	private async send(
		topic: Topic,
		bytes: Bytes,
		id: EventId,
		staged: PublishReservation,
	): Promise<void> {
		try {
			if (staged.remainingMs() === 0)
				throw new PublishOutcomeError("refused", "deadline", id);
			await this.publisher.publish(
				topic,
				bytes,
				this.sharedWindow ? staged : undefined,
			);
		} catch (error) {
			this.probe.dispatchFailed(topic, error);
			if (error instanceof PublishOutcomeError)
				throw new PublishOutcomeError(error.outcome, error.cause, id);

			throw new PublishOutcomeError("unknown", error, id);
		}
		this.probe.dispatched(topic);
	}
}
