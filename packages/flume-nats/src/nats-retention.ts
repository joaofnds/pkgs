import { Topic, TopologyMismatchError } from "@joaofnds/flume";
import { JetStreamManager, StreamState } from "@nats-io/jetstream";
import {
	NatsConsumerReceipt,
	NatsStreamReceipt,
	NatsTopology,
} from "./nats-topology";

export interface NatsEvidenceRange {
	readonly route?: "replay";
	readonly generation: string;
	readonly manifestRevision: string;
	readonly membershipRevision: number;
	readonly stream: NatsStreamReceipt;
	readonly consumer: NatsConsumerReceipt;
	readonly firstSequence: number;
	readonly lastSequence: number;
}

/** The host verifies successful effects or confirmed durable parking for every
 * entitled record in sequence order. An unknown position stops the prefix. */
export interface NatsSettlementEvidence {
	readonly timeoutMs?: number;
	confirmedThrough(
		range: NatsEvidenceRange,
		signal: AbortSignal,
	): Promise<number | undefined>;
}

export interface NatsPurgeMember {
	readonly consumer: NatsConsumerReceipt;
	readonly nativeFloor: number;
	readonly evidenceFloor: number;
}

export interface NatsPurgeIntent {
	readonly replayMember?: string;
	readonly topic: string;
	readonly generation: string;
	readonly manifestRevision: string;
	readonly membershipRevision: number;
	readonly stream: NatsStreamReceipt;
	readonly firstSequence: number;
	/** JetStream retains this sequence. */
	readonly beforeSequence: number;
	readonly members: readonly NatsPurgeMember[];
}

export type NatsRetentionLimit =
	| { readonly kind: "none" }
	| { readonly kind: "span" }
	| { readonly kind: "unsubscribed" }
	| { readonly kind: "member" | "evidence"; readonly durable: string };

export interface NatsRetentionObservation {
	readonly intent: NatsPurgeIntent;
	readonly limit: NatsRetentionLimit;
	readonly state: StreamState;
	readonly maxBytes: number;
}

export const MAX_PURGE_SPAN = 1024;
function requireProof(
	condition: boolean,
	requirement: string,
): asserts condition {
	if (!condition)
		throw new TopologyMismatchError("nats.retention", requirement);
}
function position(n: number, min = 0) {
	return Number.isSafeInteger(n) && n >= min;
}
function retainedStart(state: StreamState) {
	requireProof(
		position(state.last_seq) && state.last_seq < Number.MAX_SAFE_INTEGER,
		"a safely representable stream frontier",
	);
	const first = state.messages === 0 ? state.last_seq + 1 : state.first_seq;
	requireProof(
		position(first, 1) &&
			position(state.messages) &&
			state.messages === state.last_seq - first + 1,
		"a contiguous retained range",
	);
	return first;
}

export function settledFloor({ consumer, nativeFloor }: NatsPurgeMember) {
	return Math.max(consumer.startSequence - 1, nativeFloor);
}

function sameStream(left: NatsStreamReceipt, right: NatsStreamReceipt) {
	return (
		left.stream === right.stream &&
		left.created === right.created &&
		left.operationId === right.operationId
	);
}

/** The deployment journal serializes capture, application and recovery with
 * membership changes. The destructive method is internal to that authority. */
export class NatsRetention {
	constructor(
		private readonly jsm: JetStreamManager,
		private readonly topology: NatsTopology,
		private readonly evidence: {
			confirmedThrough(range: NatsEvidenceRange): Promise<number | undefined>;
		},
	) {}

	async inspectPurge(
		topic: Topic,
		membershipRevision: number,
	): Promise<NatsPurgeIntent> {
		return this.inspect(topic, membershipRevision, Number.MAX_SAFE_INTEGER);
	}

	async inspectReplayPurge(parking: Topic, membershipRevision: number) {
		return this.inspect(
			parking,
			membershipRevision,
			Number.MAX_SAFE_INTEGER,
			"replay",
		);
	}

	async inspectPressure(topic: Topic, membershipRevision: number) {
		return this.observe(topic, membershipRevision, Number.MAX_SAFE_INTEGER);
	}

	private async inspect(
		topic: Topic,
		membershipRevision: number,
		maximumBefore: number,
		replay?: "replay",
	): Promise<NatsPurgeIntent> {
		requireProof(
			this.topology.manifest.partition(topic).subscriptions.length > 0,
			"at least one registered member",
		);
		const observed = await this.observe(
			topic,
			membershipRevision,
			maximumBefore,
			replay,
		);
		return observed.intent;
	}

	private async observe(
		topic: Topic,
		membershipRevision: number,
		maximumBefore: number,
		replay?: "replay",
	): Promise<NatsRetentionObservation> {
		const { manifest } = this.topology;
		const partition = manifest.partition(topic);
		requireProof(
			replay
				? partition.subscriptions.some((m) => m.parking.equals(topic))
				: topic.equals(partition.topic),
			"a registered entitlement partition",
		);
		requireProof(
			position(membershipRevision),
			"a recorded membership revision",
		);
		const {
			stream,
			state,
			maxBytes,
			members: registered,
		} = await this.topology.inspectPartition(this.jsm, topic, replay);
		const firstSequence = retainedStart(state);
		let beforeSequence = Math.min(
			maximumBefore,
			state.last_seq + 1,
			firstSequence + MAX_PURGE_SPAN,
		);
		let limit: NatsRetentionLimit = { kind: "span" };
		if (registered.length === 0) {
			beforeSequence = firstSequence;
			limit = { kind: "unsubscribed" };
		}
		const members: NatsPurgeMember[] = [];
		const identity = {
			generation: manifest.generation,
			manifestRevision: manifest.revision,
			membershipRevision,
			stream,
		};
		for (const { consumer, descriptor: info } of registered) {
			const nativeFloor = info.ack_floor.stream_seq;
			requireProof(
				position(nativeFloor) &&
					position(info.delivered.stream_seq) &&
					nativeFloor <= info.delivered.stream_seq,
				"a valid native stream acknowledgement floor",
			);
			const firstEntitled = Math.max(firstSequence, consumer.startSequence);
			const lastSequence = Math.min(nativeFloor, beforeSequence - 1);
			let evidenceFloor = firstEntitled - 1;
			if (firstEntitled <= lastSequence) {
				const confirmed = await this.evidence.confirmedThrough({
					...identity,
					...(replay && { route: replay }),
					consumer,
					firstSequence: firstEntitled,
					lastSequence,
				});
				if (confirmed !== undefined) {
					requireProof(
						position(confirmed, evidenceFloor) && confirmed <= lastSequence,
						"a contiguous host-attested frontier within the requested range",
					);
					evidenceFloor = confirmed;
				}
			}
			const member = { consumer, nativeFloor, evidenceFloor };
			members.push(member);

			const settledBefore = settledFloor(member) + 1;
			if (evidenceFloor < lastSequence) {
				beforeSequence = evidenceFloor + 1;
				limit = { kind: "evidence", durable: consumer.durable };
			} else if (
				settledBefore < beforeSequence ||
				(settledBefore === beforeSequence && limit.kind !== "member")
			) {
				beforeSequence = settledBefore;
				limit = { kind: "member", durable: consumer.durable };
			}
		}
		// Old or unknown evidence can pin the first retained record.
		beforeSequence = Math.max(firstSequence, beforeSequence);
		if (beforeSequence > state.last_seq) limit = { kind: "none" };
		const intent = {
			...identity,
			topic: topic.name,
			...(replay && { replayMember: topic.key() }),
			firstSequence,
			beforeSequence,
			members,
		};
		return { intent, limit, state, maxBytes };
	}

	async purge(intent: NatsPurgeIntent): Promise<{ through: number }> {
		const { manifest } = this.topology;
		requireProof(
			intent.generation === manifest.generation &&
				intent.manifestRevision === manifest.revision,
			"the recorded generation and manifest",
		);
		requireProof(
			position(intent.firstSequence, 1) &&
				position(intent.beforeSequence, intent.firstSequence) &&
				intent.beforeSequence - intent.firstSequence <= MAX_PURGE_SPAN,
			"a bounded exclusive cutoff",
		);
		const live = new Topic(intent.topic);
		const replay = intent.replayMember === undefined ? undefined : "replay";
		const topic = !replay
			? live
			: manifest
					.partition(live)
					.subscriptions.find((m) => m.parking.key() === intent.replayMember)
					?.parking;
		requireProof(topic !== undefined, "the recorded replay member");
		const verified = await this.inspect(
			topic,
			intent.membershipRevision,
			intent.beforeSequence,
			replay,
		);
		requireProof(
			sameStream(intent.stream, verified.stream),
			"the original stream incarnation",
		);
		requireProof(
			verified.firstSequence >= intent.firstSequence &&
				verified.beforeSequence >= intent.beforeSequence,
			"the recorded retained prefix still safe to purge",
		);
		requireProof(
			intent.members.length === verified.members.length,
			"the recorded membership",
		);
		for (const [index, actual] of verified.members.entries()) {
			const saved = intent.members[index];
			requireProof(
				saved.consumer.durable === actual.consumer.durable &&
					saved.consumer.created === actual.consumer.created &&
					saved.consumer.operationId === actual.consumer.operationId &&
					sameStream(saved.consumer.stream, actual.consumer.stream) &&
					saved.consumer.startSequence === actual.consumer.startSequence &&
					position(saved.nativeFloor) &&
					actual.nativeFloor >= saved.nativeFloor &&
					position(saved.evidenceFloor) &&
					saved.evidenceFloor >= intent.beforeSequence - 1 &&
					(intent.beforeSequence === intent.firstSequence ||
						settledFloor(saved) >= intent.beforeSequence - 1),
				"unchanged registered consumers and monotonic acknowledgement floors",
			);
		}
		if (verified.firstSequence < intent.beforeSequence) {
			const result = await this.jsm.streams.purge(verified.stream.stream, {
				seq: intent.beforeSequence,
			});
			requireProof(result.success, "a broker-confirmed prefix purge");
			const after = await this.topology.inspectStream(this.jsm, topic, replay);
			requireProof(
				retainedStart(after.state) >= intent.beforeSequence,
				"authoritative removal of the recorded prefix",
			);
		}
		return { through: intent.beforeSequence - 1 };
	}
}
