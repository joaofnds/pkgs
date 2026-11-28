import { createHash, randomUUID } from "node:crypto";
import {
	BroadcastGrant,
	ConsumerBindingError,
	DeliveryMode,
	ManifestSubscription,
	validateAddressPart,
} from "@joaofnds/flume";
import {
	JetStreamApiCodes,
	JetStreamApiError,
	JetStreamManager,
	jetstream,
	StreamInfo,
} from "@nats-io/jetstream";
import { evidenceObject, isCreationTime } from "./nats-grant-evidence";
import {
	installIssuance,
	MAX_MEMBER_ISSUANCES,
	NatsIssuanceWitness,
	verifyIssuance,
	verifyMemberHead,
} from "./nats-member-witness";
import { NatsSession } from "./nats-session";
import { NatsStreamReceipt, NatsTopology } from "./nats-topology";
import {
	claimBytes,
	requireMatch,
	streamConfig,
	validateStream,
} from "./nats-topology-profile";

/** The grant metadata and committed physical receipt travel with the issued credential. */
export interface NatsBroadcastGrant extends BroadcastGrant {
	readonly claim: NatsStreamReceipt;
	readonly witness: NatsIssuanceWitness;
}

export function natsClaimAddress(grant: BroadcastGrant) {
	const digest = createHash("sha256")
		.update(
			JSON.stringify([
				grant.authority,
				grant.generation,
				grant.member,
				grant.issuanceId,
				grant.principal,
			]),
		)
		.digest("base64url");
	return {
		stream: { name: `flume_claim_v1_${digest}` },
		subject: `flume_claim_v1.${digest}`,
	};
}

function requireGrant(
	topology: NatsTopology,
	member: ManifestSubscription,
	grant: BroadcastGrant,
) {
	requireMatch(
		member.delivery === DeliveryMode.Broadcast &&
			member.manifestRevision === topology.manifest.revision &&
			grant.member === member.parking.key(),
		"claim.member",
	);
	requireMatch(
		topology.authority !== undefined &&
			grant.authority === topology.authority &&
			grant.generation === topology.manifest.generation,
		"claim.authority",
	);
}

function claimConfig(
	topology: NatsTopology,
	member: ManifestSubscription,
	grant: BroadcastGrant,
	witness: NatsIssuanceWitness,
) {
	const address = natsClaimAddress(grant);
	const consumer = topology.consumerReceipt(member);
	const replay = topology.consumerReceipt(member, "replay");
	return {
		...streamConfig(address, claimBytes, 768, topology.profile.replicas, {
			"flume.operation": grant.issuanceId,
			"flume.witnessCreated": witness.created,
			"flume.witnessOperation": witness.operationId,
			"flume.witnessSequence": String(witness.sequence),
			"flume.consumerCreated": consumer.created,
			"flume.streamCreated": consumer.stream.created,
			"flume.replayCreated": replay.created,
			"flume.replayStreamCreated": replay.stream.created,
		}),
		max_msgs: 1,
		deny_purge: true,
	};
}

function grantMetadata(grant: Record<string, unknown>): BroadcastGrant {
	const { authority, generation, member, issuanceId, principal } = grant;
	validateAddressPart(authority, "nats.claim.authority");
	validateAddressPart(generation, "nats.claim.generation");
	validateAddressPart(issuanceId, "nats.claim.issuanceId");
	validateAddressPart(principal, "nats.claim.principal");
	requireMatch(typeof member === "string" && member.length > 0, "claim.member");
	return { authority, generation, member, issuanceId, principal };
}

/** A previously committed receipt can be reconciled without creating a claim stream. */
export async function verifyNatsClaim(
	jsm: JetStreamManager,
	topology: NatsTopology,
	member: ManifestSubscription,
	grant: BroadcastGrant,
): Promise<NatsBroadcastGrant> {
	const saved = snapshotGrant(grant);
	requireGrant(topology, member, saved);
	const expected = claimConfig(topology, member, saved, saved.witness);
	requireMatch(
		saved.claim.stream === expected.name &&
			saved.claim.operationId === saved.issuanceId,
		"claim.receipt",
	);
	await verifyIssuance(jsm, topology, member, saved);
	const info = await jsm.streams.info(expected.name);
	requireMatch(info.created === saved.claim.created, "claim.incarnation");
	validateStream(info.config, expected);
	await topology.inspectConsumer(jsm, member);
	await topology.inspectConsumer(jsm, member, "replay");
	return saved;
}

/** Called by the deployment authority after recording an issuance, before delivering credentials. */
export async function provisionNatsClaim(
	jsm: JetStreamManager,
	topology: NatsTopology,
	member: ManifestSubscription,
	grant: BroadcastGrant,
	previous: NatsBroadcastGrant | null = null,
): Promise<NatsBroadcastGrant> {
	evidenceObject(grant, "claim.grant");
	if ("claim" in grant || "witness" in grant)
		return verifyNatsClaim(jsm, topology, member, grant);
	const saved = grantMetadata(grant);
	requireGrant(topology, member, saved);
	const predecessor = previous === null ? null : snapshotGrant(previous);
	await topology.inspectConsumer(jsm, member);
	await topology.inspectConsumer(jsm, member, "replay");
	const registered = await installIssuance(
		jsm,
		topology,
		member,
		saved,
		predecessor,
		async (witness, committedCreated) => {
			const expected = claimConfig(topology, member, saved, witness);
			let info: StreamInfo;
			try {
				info = await jsm.streams.info(expected.name);
			} catch (error) {
				if (
					committedCreated !== null ||
					!(
						error instanceof JetStreamApiError &&
						error.code === JetStreamApiCodes.StreamNotFound
					)
				)
					throw error;
				info = await jsm.streams.add(expected);
			}
			requireMatch(
				committedCreated === null || info.created === committedCreated,
				"claim.incarnation",
			);
			validateStream(info.config, expected);
			return {
				stream: expected.name,
				created: info.created,
				operationId: saved.issuanceId,
			};
		},
	);
	return snapshotGrant({ ...saved, ...registered });
}

function receipt(value: unknown, field: string): NatsStreamReceipt {
	evidenceObject(value, field);
	const { stream, operationId, created } = value;
	requireMatch(
		typeof stream === "string" &&
			stream.length > 0 &&
			typeof operationId === "string" &&
			operationId.length > 0 &&
			isCreationTime(created),
		field,
	);
	return { stream, operationId, created };
}

function snapshotGrant(value: unknown): NatsBroadcastGrant {
	evidenceObject(value, "claim.grant");
	const metadata = grantMetadata(value);
	const claim = receipt(value.claim, "claim.receipt");
	const witness = value.witness;
	evidenceObject(witness, "witness.receipt");
	const marker = receipt(witness, "witness.receipt");
	const sequence = witness.sequence;
	requireMatch(
		typeof sequence === "number" &&
			Number.isSafeInteger(sequence) &&
			sequence >= 1 &&
			sequence <= MAX_MEMBER_ISSUANCES,
		"witness.receipt",
	);
	requireMatch(
		claim.stream === natsClaimAddress(metadata).stream.name &&
			claim.operationId === metadata.issuanceId,
		"claim.receipt",
	);
	return Object.freeze({
		...metadata,
		claim: Object.freeze(claim),
		witness: Object.freeze({ ...marker, sequence }),
	});
}

export function registeredGrants(
	grants: readonly NatsBroadcastGrant[] | undefined,
): ReadonlyMap<string, NatsBroadcastGrant> {
	const entries = new Map<string, NatsBroadcastGrant>();
	if (grants === undefined) return entries;
	const count = Array.isArray(grants) ? grants.length : -1;
	requireMatch(
		Number.isSafeInteger(count) && count >= 0 && count <= 256,
		"claim.grants",
	);
	for (let i = 0; i < count; i++) {
		const snapshot = snapshotGrant(grants[i]);
		requireMatch(!entries.has(snapshot.member), "claim.unique");
		entries.set(snapshot.member, snapshot);
	}
	return entries;
}

/** Permission to reuse a confirmed claim is private to the original prepared handle. */
export class NatsBroadcastClaim {
	private confirmed = false;
	private readonly expected;
	constructor(
		private readonly topology: NatsTopology,
		private readonly member: ManifestSubscription,
		private readonly grant: NatsBroadcastGrant,
		principal: string | undefined,
	) {
		requireGrant(topology, member, grant);
		this.expected = claimConfig(topology, member, grant, grant.witness);
		requireMatch(principal === grant.principal, "claim.principal");
		requireMatch(
			grant.claim.stream === this.expected.name &&
				grant.claim.operationId === grant.issuanceId,
			"claim.receipt",
		);
	}

	async verify(
		connection: NatsSession,
		timeoutMs: number,
		assertCurrent: () => void,
	) {
		assertCurrent();
		const context = await connection.control.request("$SYS.REQ.USER.INFO");
		const { data } = context.json<{ data?: { user?: string } }>();
		requireMatch(
			data?.user === this.grant.principal,
			"claim.authenticatedPrincipal",
		);
		assertCurrent();
		await verifyMemberHead(
			connection.jsm,
			this.topology,
			this.member,
			this.grant,
		);
		assertCurrent();
		const info = await connection.jsm.streams.info(this.expected.name);
		requireMatch(
			info.created === this.grant.claim.created,
			"claim.incarnation",
		);
		validateStream(info.config, this.expected);
		const { messages, first_seq, last_seq } = info.state;
		if (this.confirmed) {
			requireMatch(
				messages === 1 && first_seq === 1 && last_seq === 1,
				"claim.retained",
			);
			return;
		}
		if (messages !== 0 || last_seq !== 0)
			throw new ConsumerBindingError(
				"refused",
				new Error("broadcast grant was already claimed"),
			);
		assertCurrent();
		const client = jetstream(connection.control, { timeout: timeoutMs });
		const deadline = performance.now() + timeoutMs;
		const { subject } = natsClaimAddress(this.grant);
		const result = await client.publish(subject, randomUUID(), {
			retries: 1,
			expect: { streamName: this.expected.name, lastSubjectSequence: 0 },
		});
		requireMatch(
			performance.now() < deadline &&
				!result.duplicate &&
				result.stream === this.expected.name &&
				result.seq === 1,
			"claim.confirmed",
		);
		this.confirmed = true;
	}
}
