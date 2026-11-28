import { InvalidFlumeConfigurationError, Subscription } from "@joaofnds/flume";
import {
	AckPolicy,
	ConsumerConfig,
	DeliverPolicy,
	JetStreamApiCodes,
	JetStreamApiError,
	RetentionPolicy,
	StreamConfig,
} from "@nats-io/jetstream";
import { ConsumerAddress, StreamAddress } from "./nats-address";

interface CreatedStream {
	readonly created: string;
}

const START_POLICY_METADATA = "flume.startPolicy";
const MAX_ATTEMPTS_METADATA = "flume.maxAttempts";

type DurableInfo = { config: Partial<ConsumerConfig> };
export interface JetStreamAdmin<T extends DurableInfo = DurableInfo> {
	streams: {
		info(stream: string): Promise<CreatedStream>;
		add(cfg: Partial<StreamConfig> & { name: string }): Promise<CreatedStream>;
	};
	consumers: {
		info(stream: string, consumer: string): Promise<T>;
		add(stream: string, cfg: Partial<ConsumerConfig>): Promise<T>;
	};
}

function hasApiCode(error: unknown, code: number): boolean {
	return error instanceof JetStreamApiError && error.code === code;
}

// resolves with the stream's creation time, which a deleted and recreated
// stream changes
export async function ensureStream(
	admin: JetStreamAdmin,
	stream: StreamAddress,
): Promise<string> {
	try {
		const info = await admin.streams.info(stream.name);
		return info.created;
	} catch (error) {
		if (!hasApiCode(error, JetStreamApiCodes.StreamNotFound)) throw error;

		const info = await admin.streams.add({
			name: stream.name,
			subjects: [`${stream.subjectPrefix}.>`],
			retention: RetentionPolicy.Limits,
		});
		return info.created;
	}
}

export function deliverPolicyFor(sub: Subscription): DeliverPolicy {
	return sub.startFrom === "beginning" ? DeliverPolicy.All : DeliverPolicy.New;
}

export async function ensureConsumer<T extends DurableInfo>(
	admin: JetStreamAdmin<T>,
	{ stream, durable, subject }: ConsumerAddress,
	{
		ackWaitMs,
		maxAttempts,
		startPolicy,
		createPolicy = startPolicy,
		requireExisting = false,
	}: {
		readonly ackWaitMs: number;
		readonly maxAttempts: number;
		readonly startPolicy: DeliverPolicy;
		readonly createPolicy?: DeliverPolicy;
		readonly requireExisting?: boolean;
	},
): Promise<T> {
	const config = {
		durable_name: durable,
		filter_subject: subject,
		ack_policy: AckPolicy.Explicit,
		deliver_policy: createPolicy,
		ack_wait: ackWaitMs * 1_000_000,
		max_deliver: -1,
		metadata: {
			[START_POLICY_METADATA]: startPolicy,
			[MAX_ATTEMPTS_METADATA]: String(maxAttempts),
		},
	};
	try {
		const existing = await admin.consumers.info(stream.name, durable);
		requireMatchingConfig(existing.config, config, startPolicy);
		return existing;
	} catch (error) {
		if (
			requireExisting ||
			!hasApiCode(error, JetStreamApiCodes.ConsumerNotFound)
		)
			throw error;
	}

	return admin.consumers.add(stream.name, config);
}

function requireMatchingConfig(
	existing: Partial<ConsumerConfig>,
	requested: Partial<ConsumerConfig>,
	startPolicy: DeliverPolicy,
): void {
	const checks = {
		filter_subject:
			existing.filter_subject === requested.filter_subject &&
			!existing.filter_subjects?.length,
		ack_policy: existing.ack_policy === requested.ack_policy,
		ack_wait: existing.ack_wait === requested.ack_wait,
		max_deliver: existing.max_deliver === requested.max_deliver,
		max_attempts:
			existing.metadata?.[MAX_ATTEMPTS_METADATA] ===
			requested.metadata?.[MAX_ATTEMPTS_METADATA],
		backoff: !existing.backoff?.length,
		deliver_subject: !existing.deliver_subject,
		start_policy:
			existing.metadata?.[START_POLICY_METADATA] === startPolicy &&
			(existing.deliver_policy === startPolicy ||
				existing.deliver_policy === DeliverPolicy.All),
	};
	const mismatch = Object.entries(checks).find(([, matches]) => !matches)?.[0];
	if (mismatch !== undefined) {
		throw new InvalidFlumeConfigurationError(
			`nats.consumer.${mismatch}`,
			"compatible with the existing durable configuration",
		);
	}
}
