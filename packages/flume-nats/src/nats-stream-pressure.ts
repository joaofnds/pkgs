import { TopologyMismatchError } from "@joaofnds/flume";
import {
	MAX_PURGE_SPAN,
	NatsPurgeIntent,
	NatsPurgeMember,
	NatsRetentionObservation,
} from "./nats-retention";

/** What stops a purge made now short of the stream's last message. */
export type NatsPurgeLimit =
	| { readonly kind: "none" }
	| {
			readonly kind: "member" | "evidence";
			readonly subscription: string;
			readonly durable: string;
	  }
	| { readonly kind: "span" };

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

function settledFloor({ consumer, nativeFloor }: NatsPurgeMember) {
	return Math.max(consumer.startSequence - 1, nativeFloor);
}

type Named = (member: NatsPurgeMember) => {
	subscription: string;
	durable: string;
};

function purgeLimit(
	intent: NatsPurgeIntent,
	lastSequence: number,
	name: Named,
): NatsPurgeLimit {
	const before = intent.beforeSequence;
	if (before > lastSequence) return { kind: "none" };

	const holder = intent.members.find((m) => settledFloor(m) + 1 <= before);
	if (holder) return { kind: "member", ...name(holder) };

	// Evidence is requested only up to the span, so at the span it explains nothing.
	const unconfirmed = intent.members.find((m) => m.evidenceFloor + 1 <= before);
	if (unconfirmed && before < intent.firstSequence + MAX_PURGE_SPAN)
		return { kind: "evidence", ...name(unconfirmed) };
	return { kind: "span" };
}

export function streamPressure(params: {
	readonly observation: NatsRetentionObservation;
	readonly subscriptions: ReadonlyMap<string, string>;
	readonly threshold: number;
}): NatsStreamPressure {
	const { intent, state, maxBytes } = params.observation;
	const name: Named = (member) => {
		const subscription = params.subscriptions.get(member.consumer.durable);
		if (subscription === undefined)
			throw new TopologyMismatchError(
				"nats.retention.pressure",
				"a durable registered for the topic",
			);
		return { subscription, durable: member.consumer.durable };
	};
	const level = state.bytes / maxBytes;

	return {
		stream: intent.stream.stream,
		bytes: state.bytes,
		maxBytes,
		level,
		high: level >= params.threshold,
		purgeable: intent.beforeSequence - intent.firstSequence,
		limit: purgeLimit(intent, state.last_seq, name),
		members: intent.members.map((member) => ({
			...name(member),
			unsettled: state.last_seq - settledFloor(member),
		})),
	};
}
