import {
	InvalidFlumeConfigurationError,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	TopologyMismatchError,
} from "@joaofnds/flume";
import {
	AckPolicy,
	ConsumerConfig,
	DeliverPolicy,
	DiscardPolicy,
	PersistMode,
	ReplayPolicy,
	RetentionPolicy,
	StorageType,
	StreamConfig,
} from "@nats-io/jetstream";
import { ConsumerAddress, TopicAddress } from "./nats-address";

export const maxMemberIssuances = 128;
export const witnessBytes = 128 * 1024;
export const claimBytes = 1024;

export interface NatsTopologyOptions {
	readonly profile?: "replicated" | "single-node-test";
	readonly liveBytes?: number;
	readonly parkingBytes?: number;
	readonly ackWaitMs?: number;
	readonly parkingRetentionMs?: number;
}

const MAX_PARKING_RETENTION_MS = 365 * 86_400_000;

function quantity(field: string, value: number, min: number, max: number) {
	if (!Number.isSafeInteger(value) || value < min || value > max)
		throw new InvalidFlumeConfigurationError(
			field,
			`an integer from ${min} to ${max}`,
		);
	return value;
}

export class NatsTopologyProfile {
	readonly replicas: 1 | 3;
	readonly liveBytes: number;
	readonly parkingBytes: number;
	readonly ackWaitMs: number;
	readonly parkingRetentionMs?: number;

	constructor(options: NatsTopologyOptions = {}) {
		if (
			typeof options !== "object" ||
			options === null ||
			(Object.getPrototypeOf(options) !== null &&
				Object.getPrototypeOf(options) !== Object.prototype) ||
			Reflect.ownKeys(options).some(
				(key) =>
					![
						"profile",
						"liveBytes",
						"parkingBytes",
						"ackWaitMs",
						"parkingRetentionMs",
					].includes(String(key)),
			)
		)
			throw new InvalidFlumeConfigurationError(
				"nats.topology.options",
				"a plain object with supported profile settings",
			);
		const {
			profile: kind = "replicated",
			liveBytes = 768 * 1024 ** 2,
			parkingBytes = 256 * 1024 ** 2,
			ackWaitMs = 30000,
			parkingRetentionMs,
		} = options;
		if (kind !== "replicated" && kind !== "single-node-test")
			throw new InvalidFlumeConfigurationError(
				"nats.topology.profile",
				"replicated or single-node-test",
			);
		this.replicas = kind === "replicated" ? 3 : 1;
		this.liveBytes = quantity(
			"nats.topology.liveBytes",
			liveBytes,
			this.replicas === 3 ? MAX_LIVE_FRAME_BYTES + 1024 : 1,
			768 * 1024 ** 2,
		);
		this.parkingBytes = quantity(
			"nats.topology.parkingBytes",
			parkingBytes,
			this.replicas === 3 ? MAX_PARKING_FRAME_BYTES + 1024 : 1,
			256 * 1024 ** 2,
		);
		this.ackWaitMs = quantity(
			"nats.topology.ackWaitMs",
			ackWaitMs,
			15000,
			120000,
		);
		if (parkingRetentionMs !== undefined)
			this.parkingRetentionMs = quantity(
				"nats.topology.parkingRetentionMs",
				parkingRetentionMs,
				1,
				MAX_PARKING_RETENTION_MS,
			);
		Object.freeze(this);
	}
}

export function requireMatch(matches: boolean, field: string): asserts matches {
	if (!matches)
		throw new TopologyMismatchError(
			`nats.topology.${field}`,
			"compatible with the registered topology",
		);
}

export function streamConfig(
	address: TopicAddress,
	maxBytes: number,
	maxMessageBytes: number,
	replicas: number,
	metadata: Record<string, string>,
): Partial<StreamConfig> & { name: string } {
	return {
		name: address.stream.name,
		subjects: [address.subject],
		storage: StorageType.File,
		retention: RetentionPolicy.Limits,
		discard: DiscardPolicy.New,
		max_bytes: maxBytes,
		max_consumers: -1,
		max_msgs: -1,
		max_msgs_per_subject: -1,
		max_age: 0,
		max_msg_size: maxMessageBytes,
		num_replicas: replicas,
		deny_delete: true,
		metadata,
	};
}

export function validateStream(
	actual: StreamConfig,
	expected: ReturnType<typeof streamConfig>,
): void {
	for (const field of [
		"name",
		"storage",
		"retention",
		"discard",
		"max_bytes",
		"max_consumers",
		"max_msgs",
		"max_msgs_per_subject",
		"max_age",
		"max_msg_size",
		"num_replicas",
		"deny_delete",
	] as const) {
		requireMatch(actual[field] === expected[field], `stream.${field}`);
	}
	requireMatch(
		actual.subjects?.length === 1 &&
			actual.subjects[0] === expected.subjects?.[0],
		"stream.subjects",
	);
	for (const field of [
		"allow_rollup_hdrs",
		"allow_msg_ttl",
		"allow_msg_schedules",
		"allow_msg_counter",
		"allow_atomic",
		"allow_batched",
		"subject_delete_marker_ttl",
		"subject_transform",
		"republish",
		"mirror",
		"mirror_direct",
		"no_ack",
		"sealed",
		"discard_new_per_subject",
	] as const) {
		requireMatch(!actual[field], `stream.${field}`);
	}
	requireMatch(
		Boolean(actual.deny_purge) === Boolean(expected.deny_purge),
		"stream.deny_purge",
	);
	requireMatch(!actual.sources?.length, "stream.sources");
	requireMatch(
		!actual.persist_mode || actual.persist_mode === PersistMode.Default,
		"stream.persist_mode",
	);
	requireMatch(
		!actual.consumer_limits?.inactive_threshold &&
			!actual.consumer_limits?.max_ack_pending,
		"stream.consumer_limits",
	);
	requireMetadata(actual.metadata, expected.metadata);
}

function requireMetadata(
	actual: Record<string, string> | undefined,
	expected: Record<string, string> | undefined,
) {
	for (const [key, value] of Object.entries(expected ?? {}))
		requireMatch(actual?.[key] === value, `metadata.${key}`);
}

export function durableConfig(
	address: ConsumerAddress,
	start: number,
	profile: NatsTopologyProfile,
	metadata: Record<string, string>,
): Partial<ConsumerConfig> {
	return {
		durable_name: address.durable,
		filter_subject: address.subject,
		ack_policy: AckPolicy.Explicit,
		deliver_policy: DeliverPolicy.StartSequence,
		opt_start_seq: start,
		ack_wait: profile.ackWaitMs * 1_000_000,
		max_deliver: -1,
		num_replicas: profile.replicas,
		max_ack_pending: 1000,
		max_waiting: 512,
		replay_policy: ReplayPolicy.Instant,
		metadata,
	};
}

export function validateDurable(
	actual: ConsumerConfig,
	expected: Partial<ConsumerConfig>,
): void {
	for (const field of [
		"durable_name",
		"filter_subject",
		"ack_policy",
		"deliver_policy",
		"opt_start_seq",
		"ack_wait",
		"max_deliver",
		"num_replicas",
		"max_ack_pending",
		"max_waiting",
		"replay_policy",
	] as const) {
		requireMatch(actual[field] === expected[field], `consumer.${field}`);
	}
	for (const field of [
		"opt_start_time",
		"deliver_subject",
		"deliver_group",
		"headers_only",
		"inactive_threshold",
		"max_batch",
		"max_bytes",
		"max_expires",
		"mem_storage",
		"pause_until",
		"rate_limit_bps",
		"flow_control",
		"idle_heartbeat",
	] as const) {
		requireMatch(!actual[field], `consumer.${field}`);
	}
	requireMatch(!actual.filter_subjects?.length, "consumer.filter_subjects");
	requireMatch(!actual.backoff?.length, "consumer.backoff");
	requireMatch(
		!actual.priority_groups?.length &&
			(!actual.priority_policy || actual.priority_policy === "none"),
		"consumer.priority",
	);
	requireMetadata(actual.metadata, expected.metadata);
}
