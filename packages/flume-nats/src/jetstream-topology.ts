import { Subscription } from "@joaofnds/flume";
import {
	AckPolicy,
	ConsumerConfig,
	DeliverPolicy,
	JetStreamApiCodes,
	JetStreamApiError,
	RetentionPolicy,
	StreamConfig,
} from "@nats-io/jetstream";
import { STREAM, STREAM_SUBJECTS, subjectFor } from "./subject";

interface CreatedStream {
	readonly created: string;
}

export interface JetStreamAdmin {
	streams: {
		info(stream: string): Promise<CreatedStream>;
		add(cfg: Partial<StreamConfig> & { name: string }): Promise<CreatedStream>;
	};
	consumers: {
		info(stream: string, consumer: string): Promise<unknown>;
		add(stream: string, cfg: Partial<ConsumerConfig>): Promise<unknown>;
	};
}

function hasApiCode(error: unknown, code: number): boolean {
	return error instanceof JetStreamApiError && error.code === code;
}

// resolves with the stream's creation time, which a deleted and recreated
// stream changes
export async function ensureStream(admin: JetStreamAdmin): Promise<string> {
	try {
		const info = await admin.streams.info(STREAM);
		return info.created;
	} catch (error) {
		if (!hasApiCode(error, JetStreamApiCodes.StreamNotFound)) throw error;

		const info = await admin.streams.add({
			name: STREAM,
			subjects: STREAM_SUBJECTS,
			retention: RetentionPolicy.Limits,
		});
		return info.created;
	}
}

export function deliverPolicyFor(sub: Subscription): DeliverPolicy {
	return sub.startFrom === "beginning" ? DeliverPolicy.All : DeliverPolicy.New;
}

export async function ensureConsumer(
	admin: JetStreamAdmin,
	durable: string,
	sub: Subscription,
	ackWaitMs: number,
	deliverPolicy: DeliverPolicy,
): Promise<void> {
	try {
		await admin.consumers.info(STREAM, durable);
		return;
	} catch (error) {
		if (!hasApiCode(error, JetStreamApiCodes.ConsumerNotFound)) throw error;
	}

	await admin.consumers.add(STREAM, {
		durable_name: durable,
		filter_subject: subjectFor(sub.topic.name),
		ack_policy: AckPolicy.Explicit,
		deliver_policy: deliverPolicy,
		ack_wait: ackWaitMs * 1_000_000,
		max_deliver: -1,
	});
}
