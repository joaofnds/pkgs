import { TopologyMismatchError } from "@joaofnds/flume";
import { StreamState } from "@nats-io/jetstream";
import {
	NatsRetentionLimit,
	NatsRetentionObservation,
	settledFloor,
} from "./nats-retention";

/** What stops a purge made now short of the stream's last message. */
export type NatsPurgeLimit =
	| { readonly kind: "none" }
	| {
			readonly kind: "member" | "evidence";
			readonly subscription: string;
			readonly durable: string;
	  }
	| { readonly kind: "span" }
	| { readonly kind: "unsubscribed" };

export interface NatsMemberBacklog {
	readonly subscription: string;
	readonly durable: string;
	readonly unsettled: number;
}

export interface NatsStreamPressure {
	readonly stream: string;
	readonly bytes: number;
	readonly maxBytes: number;
	readonly level: number;
	readonly high: boolean;
	readonly purgeable: number;
	readonly limit: NatsPurgeLimit;
	readonly members: readonly NatsMemberBacklog[];
}

type Named = (durable: string) => {
	subscription: string;
	durable: string;
};

function purgeLimit(limit: NatsRetentionLimit, name: Named): NatsPurgeLimit {
	if (
		limit.kind === "none" ||
		limit.kind === "span" ||
		limit.kind === "unsubscribed"
	)
		return limit;
	return { kind: limit.kind, ...name(limit.durable) };
}

export function streamLevel(params: {
	readonly stream: string;
	readonly state: StreamState;
	readonly maxBytes: number;
	readonly threshold: number;
}) {
	const level = params.state.bytes / params.maxBytes;
	return {
		stream: params.stream,
		bytes: params.state.bytes,
		maxBytes: params.maxBytes,
		level,
		high: level >= params.threshold,
	};
}

export function streamPressure(params: {
	readonly observation: NatsRetentionObservation;
	readonly subscriptions: ReadonlyMap<string, string>;
	readonly threshold: number;
}): NatsStreamPressure {
	const { intent, limit, state, maxBytes } = params.observation;
	const name: Named = (durable) => {
		const subscription = params.subscriptions.get(durable);
		if (subscription === undefined)
			throw new TopologyMismatchError(
				"nats.retention.pressure",
				"a durable registered for the topic",
			);
		return { subscription, durable };
	};

	return {
		...streamLevel({
			stream: intent.stream.stream,
			state,
			maxBytes,
			threshold: params.threshold,
		}),
		purgeable: intent.beforeSequence - intent.firstSequence,
		limit: purgeLimit(limit, name),
		members: intent.members.map((member) => ({
			...name(member.consumer.durable),
			unsettled: state.last_seq - settledFloor(member),
		})),
	};
}
