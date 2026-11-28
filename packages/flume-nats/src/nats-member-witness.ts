import { createHash } from "node:crypto";
import {
	BroadcastGrant,
	DeliveryMode,
	ManifestSubscription,
} from "@joaofnds/flume";
import {
	JetStreamApiCodes,
	JetStreamApiError,
	JetStreamManager,
	StreamInfo,
} from "@nats-io/jetstream";
import { readWitnessRecord } from "./nats-grant-evidence";
import type { NatsStreamReceipt, NatsTopology } from "./nats-topology";
import {
	maxMemberIssuances,
	requireMatch,
	streamConfig,
	validateStream,
	witnessBytes,
} from "./nats-topology-profile";

export interface NatsIssuanceWitness extends NatsStreamReceipt {
	readonly sequence: number;
}

function digest(value: string) {
	return createHash("sha256").update(value).digest("base64url");
}

export const MAX_MEMBER_ISSUANCES = maxMemberIssuances;

export function natsMemberWitnessAddress(
	generation: string,
	member: ManifestSubscription,
) {
	const key = digest(JSON.stringify([generation, member.parking.key()]));
	return {
		stream: { name: `flume_member_v1_${key}` },
		subject: `flume_member_v1.${key}`,
	};
}

function expected(
	topology: NatsTopology,
	member: ManifestSubscription,
	id: string,
) {
	requireMatch(
		member.delivery === DeliveryMode.Broadcast &&
			member.manifestRevision === topology.manifest.revision,
		"witness.member",
	);
	const owner = topology.authority;
	requireMatch(owner !== undefined, "witness.authority");
	const receipt = topology.consumerReceipt(member);
	const replay = topology.consumerReceipt(member, "replay");
	return {
		...streamConfig(
			natsMemberWitnessAddress(topology.manifest.generation, member),
			witnessBytes,
			512,
			topology.profile.replicas,
			{
				"flume.authority": owner,
				"flume.operation": id,
				"flume.consumerCreated": receipt.created,
				"flume.streamCreated": receipt.stream.created,
				"flume.replayCreated": replay.created,
				"flume.replayStreamCreated": replay.stream.created,
			},
		),
		max_msgs: 2 * MAX_MEMBER_ISSUANCES,
		deny_purge: true,
	};
}

export async function createMemberWitness(
	jsm: JetStreamManager,
	topology: NatsTopology,
	member: ManifestSubscription,
	id: string,
): Promise<NatsStreamReceipt> {
	const config = expected(topology, member, id);
	await topology.inspectConsumer(jsm, member);
	await topology.inspectConsumer(jsm, member, "replay");
	let info: StreamInfo;
	try {
		info = await jsm.streams.info(config.name);
	} catch (error) {
		if (!(
			error instanceof JetStreamApiError &&
			error.code === JetStreamApiCodes.StreamNotFound
		))
			throw error;
		info = await jsm.streams.add(config);
	}
	validateStream(info.config, config);
	return { stream: config.name, created: info.created, operationId: id };
}

export async function inspectMemberWitness(
	jsm: JetStreamManager,
	topology: NatsTopology,
	member: ManifestSubscription,
) {
	const registered = topology.memberWitnessReceipt(member);
	const config = expected(topology, member, registered.operationId);
	const info = await jsm.streams.info(config.name);
	requireMatch(info.created === registered.created, "witness.incarnation");
	validateStream(info.config, config);
	const { messages, last_seq, first_seq } = info.state;
	requireMatch(
		messages === last_seq && (messages === 0 || first_seq === 1),
		"witness.history",
	);
	return { registered, head: last_seq };
}

interface WitnessRecord {
	readonly principal: string;
	readonly issuance: string;
	readonly identity: string;
	readonly claimCreated: string | null;
}

function record(grant: BroadcastGrant, claimCreated: string | null) {
	return JSON.stringify({
		principal: digest(grant.principal),
		issuance: digest(grant.issuanceId),
		identity: digest(
			JSON.stringify([
				grant.authority,
				grant.generation,
				grant.member,
				grant.principal,
				grant.issuanceId,
			]),
		),
		claimCreated,
	} satisfies WitnessRecord);
}

function sameReceipt(actual: NatsIssuanceWitness, expected: NatsStreamReceipt) {
	requireMatch(
		actual.stream === expected.stream &&
			actual.created === expected.created &&
			actual.operationId === expected.operationId &&
			Number.isSafeInteger(actual.sequence) &&
			actual.sequence > 0,
		"witness.receipt",
	);
}

type Issued = BroadcastGrant & {
	readonly witness: NatsIssuanceWitness;
	readonly claim: NatsStreamReceipt;
};

export async function verifyMemberHead(
	jsm: JetStreamManager,
	topology: NatsTopology,
	member: ManifestSubscription,
	grant: Issued,
) {
	const { registered, head } = await inspectMemberWitness(
		jsm,
		topology,
		member,
	);
	sameReceipt(grant.witness, registered);
	requireMatch(head === 2 * grant.witness.sequence, "witness.current");
	return registered;
}

export async function verifyIssuance(
	jsm: JetStreamManager,
	topology: NatsTopology,
	member: ManifestSubscription,
	grant: Issued,
) {
	const registered = await verifyMemberHead(jsm, topology, member, grant);
	const entry = await jsm.streams.getMessage(registered.stream, {
		last_by_subj: natsMemberWitnessAddress(grant.generation, member).subject,
	});
	requireMatch(
		entry?.seq === 2 * grant.witness.sequence &&
			entry.string() === record(grant, grant.claim.created),
		"witness.identity",
	);
}

export async function checkPriorIssuances(
	read: (
		seq: number,
	) => Promise<{ readonly seq: number; string(): string } | null>,
	through: number,
	grant: BroadcastGrant,
) {
	const principal = digest(grant.principal);
	const issuance = digest(grant.issuanceId);
	for (let seq = 1; seq < through; seq += 2) {
		const [first, second] = await Promise.all([read(seq), read(seq + 1)]);
		const reservation = readWitnessRecord(first?.string(), false);
		const commit = readWitnessRecord(second?.string(), true);
		requireMatch(
			first?.seq === seq &&
				second?.seq === seq + 1 &&
				reservation.identity === commit.identity &&
				reservation.principal === commit.principal &&
				reservation.issuance === commit.issuance,
			"witness.history",
		);
		requireMatch(
			reservation.principal !== principal && reservation.issuance !== issuance,
			"witness.reuse",
		);
	}
}

/** The first record reserves the issuance, the second pins its physical one-use marker. */
export async function installIssuance(
	jsm: JetStreamManager,
	topology: NatsTopology,
	member: ManifestSubscription,
	grant: BroadcastGrant,
	previous: Issued | null,
	marker: (
		witness: NatsIssuanceWitness,
		committedCreated: string | null,
	) => Promise<NatsStreamReceipt>,
): Promise<{ witness: NatsIssuanceWitness; claim: NatsStreamReceipt }> {
	const { registered, head } = await inspectMemberWitness(
		jsm,
		topology,
		member,
	);
	const prior = previous?.witness.sequence ?? 0;
	const committed = 2 * prior;
	const subject = natsMemberWitnessAddress(grant.generation, member).subject;
	if (previous) {
		sameReceipt(previous.witness, registered);
		requireMatch(
			previous.authority === grant.authority &&
				previous.generation === grant.generation &&
				previous.member === grant.member &&
				previous.principal !== grant.principal &&
				previous.issuanceId !== grant.issuanceId,
			"witness.predecessor",
		);
		const predecessor = await jsm.streams.getMessage(registered.stream, {
			seq: committed,
		});
		requireMatch(
			predecessor?.string() === record(previous, previous.claim.created),
			"witness.predecessor",
		);
	}
	const witness = { ...registered, sequence: prior + 1 };
	requireMatch(
		head >= committed && head <= committed + 2,
		"witness.predecessor",
	);
	await checkPriorIssuances(
		(seq) => jsm.streams.getMessage(registered.stream, { seq }),
		committed,
		grant,
	);
	if (head > committed) {
		const reserved = await jsm.streams.getMessage(registered.stream, {
			seq: committed + 1,
		});
		requireMatch(
			reserved?.string() === record(grant, null),
			"witness.reservation",
		);
	}
	if (head === committed + 2) {
		const entry = await jsm.streams.getMessage(registered.stream, {
			seq: head,
		});
		const { claimCreated: created } = readWitnessRecord(entry?.string(), true);
		requireMatch(
			created !== null && entry?.string() === record(grant, created),
			"witness.identity",
		);
		return { witness, claim: await marker(witness, created) };
	}

	const append = async (priorSequence: number, created: string | null) => {
		const ack = await jsm.jetstream().publish(subject, record(grant, created), {
			expect: { streamName: registered.stream, lastSequence: priorSequence },
			retries: 1,
		});
		requireMatch(
			ack.seq === priorSequence + 1 &&
				ack.stream === registered.stream &&
				!ack.duplicate,
			"witness.advance",
		);
	};
	if (head === committed) await append(committed, null);
	const claim = await marker(witness, null);
	await append(committed + 1, claim.created);
	return { witness, claim };
}
