import {
	InvalidFlumeConfigurationError,
	ManifestSubscription,
	Topic,
	TopologyManifest,
	TopologyMismatchError,
} from "@joaofnds/flume";
import {
	DeploymentJournal,
	SettlementEvidenceRead,
	SettlementEvidenceReads,
} from "@joaofnds/flume/operator";
import { ReclaimOptions, resolveReclaim } from "./options";
import { RedisAddresses } from "./redis-addresses";
import { RedisAdminClient } from "./redis-admin-session";
import {
	RedisTopologyReceipt,
	sameReceipt,
	streamId,
} from "./redis-registration";
import {
	RedisExpiryIntent,
	RedisRetention,
	RedisTrimIntent,
} from "./redis-retention";
import { RedisTopologyAdmin } from "./redis-topology-admin";
import { compareStreamIds } from "./stream-id";

const MAX_SPAN = 64;

/** Returns an exclusive upper bound for a contiguous range of completed effects
 * or confirmed parking belonging to this enrollment; unknown coverage pins it. */
export interface RedisSettlementEvidence {
	readonly timeoutMs?: number;
	before(
		input: {
			readonly registration: RedisTopologyReceipt;
			readonly member: ManifestSubscription;
			readonly enrolledAt: string;
			readonly membershipRevision: number;
			readonly stream: string;
			readonly route: "live" | "replay";
		},
		signal: AbortSignal,
	): Promise<string | undefined>;
	beforeReplay?: RedisSettlementEvidence["before"];
}

export interface RedisTrimResult {
	readonly cutoff: string | null;
	readonly state: RedisTrimIntent["state"];
	/** The count in this confirmed native reply. A previous attempt may have removed more. */
	readonly removed: number;
}

export interface RedisExpiryRequest {
	readonly retentionMs: number;
	readonly expectedRevision: number;
	readonly maxEntries?: number;
}

export interface RedisExpiryResult {
	readonly cutoff: string | null;
	/** The count in this confirmed native reply. A previous attempt may have removed more. */
	readonly removed: number;
}

export class RedisRetentionOperator {
	private readonly retention: RedisRetention;
	private readonly addresses: RedisAddresses;
	private readonly admin: RedisTopologyAdmin;
	private readonly reads: SettlementEvidenceReads;

	constructor(
		private readonly journal: DeploymentJournal,
		client: RedisAdminClient,
		private readonly manifest: TopologyManifest,
		registration: RedisTopologyReceipt,
		private readonly evidence: RedisSettlementEvidence,
		reclaim?: Partial<ReclaimOptions>,
	) {
		this.addresses = new RedisAddresses(manifest.generation);
		const settings = resolveReclaim(reclaim);
		this.reads = journal.settlementEvidenceReads(evidence);
		this.retention = new RedisRetention(
			client,
			manifest,
			registration,
			settings,
		);
		this.admin = new RedisTopologyAdmin(
			client,
			manifest,
			this.retention.receipt.authority,
			settings,
		);
	}

	private requireRoutes() {
		const routes = this.journal.receipt(
			"redis.routes",
			this.manifest.generation,
		);
		if (
			!routes ||
			!sameReceipt(this.retention.receipt, JSON.parse(routes)) ||
			this.retention.receipt.authority !== this.journal.status().authority
		)
			throw new TopologyMismatchError(
				"redis.retention.authority",
				"routes registered by this deployment operator",
			);
	}

	private async evidenceCutoff(
		topic: Topic,
		membershipRevision: number,
		read: SettlementEvidenceRead,
	): Promise<string | null> {
		this.requireRoutes();
		let cutoff: string | null = null;
		const members = this.manifest.partition(topic).subscriptions;
		const obtain = topic.parking
			? this.evidence.beforeReplay
			: this.evidence.before;
		if (!obtain) return null;
		for (const member of topic.parking
			? members.filter((m) => m.parking.equals(topic))
			: members) {
			const key = JSON.stringify([
				this.manifest.generation,
				member.parking.key(),
			]);
			const enrolledAt = this.journal.receipt("redis.enroll", key);
			if (!enrolledAt)
				throw new TopologyMismatchError(
					"redis.retention.member",
					"a retained enrollment receipt for each entitlement",
				);
			await this.admin.verifyEnrollment(member, enrolledAt);
			const proved = await read((signal) =>
				obtain.call(
					this.evidence,
					{
						registration: this.retention.receipt,
						member,
						enrolledAt: topic.parking ? "0-0" : enrolledAt,
						route: topic.parking ? "replay" : "live",
						stream: topic.parking
							? this.addresses.replay(topic)
							: this.addresses.stream(topic),
						membershipRevision,
					},
					signal,
				),
			);
			if (proved === undefined) return null;
			const bound = streamId(proved);
			if (cutoff === null || compareStreamIds(bound, cutoff) < 0)
				cutoff = bound;
		}
		return cutoff;
	}

	async trim(
		topic: Topic,
		expectedRevision: number,
		maxEntries = 16,
	): Promise<RedisTrimResult> {
		if (topic.parking)
			throw new TopologyMismatchError(
				"redis.trim.topic",
				"a declared live route",
			);
		requireSpan("redis.trim.maxEntries", maxEntries);
		return this.trimRoute(topic, expectedRevision, maxEntries);
	}

	async trimReplay(
		parking: Topic,
		expectedRevision: number,
		maxEntries = 16,
	): Promise<RedisTrimResult> {
		if (!parking.parking)
			throw new TopologyMismatchError(
				"redis.trimReplay.parking",
				"a declared member parking address",
			);
		requireSpan("redis.trimReplay.maxEntries", maxEntries);
		return this.trimRoute(parking, expectedRevision, maxEntries);
	}

	async expireParked(
		parking: Topic,
		{ retentionMs, expectedRevision, maxEntries = 16 }: RedisExpiryRequest,
	): Promise<RedisExpiryResult> {
		if (!parking.parking)
			throw new TopologyMismatchError(
				"redis.expireParked.parking",
				"a declared member parking address",
			);
		requireSpan("redis.expireParked.maxEntries", maxEntries);

		const expire = async (saved: string) => {
			this.requireRoutes();
			const intent: RedisExpiryIntent = JSON.parse(saved);
			const removed = await this.retention.expire(parking, intent);
			return JSON.stringify({ cutoff: intent.cutoff, removed });
		};
		const result = await this.journal.execute(
			{
				kind: "redis.expire",
				target: JSON.stringify([this.manifest.generation, parking.key()]),
				contract: JSON.stringify([
					this.retention.receipt.revision,
					retentionMs,
					maxEntries,
				]),
				expectedRevision,
			},
			{
				capture: async () => {
					this.requireRoutes();
					return JSON.stringify(
						await this.retention.inspectExpiry(
							parking,
							retentionMs,
							maxEntries,
						),
					);
				},
				apply: expire,
				reconcile: expire,
			},
		);
		const { cutoff, removed }: RedisExpiryResult = JSON.parse(result);
		return { cutoff, removed };
	}

	private async trimRoute(
		topic: Topic,
		expectedRevision: number,
		maxEntries: number,
	): Promise<RedisTrimResult> {
		const read = this.reads.budget();
		const target = JSON.stringify([this.manifest.generation, topic.key()]);
		const submit = async (saved: string) => {
			const intent: RedisTrimIntent = JSON.parse(saved);
			const limit = await this.evidenceCutoff(
				topic,
				intent.membershipRevision,
				read,
			);
			if (
				intent.cutoff !== null &&
				(limit === null || compareStreamIds(limit, intent.cutoff) < 0)
			)
				throw new TopologyMismatchError(
					"redis.retention.evidence",
					"continued coverage up to the recorded cutoff",
				);
			const removed = await this.retention.trim(intent);
			const previous = this.journal.receipt("redis.trim", target);
			const reclaimedAt =
				intent.selected > 0
					? expectedRevision + 1
					: previous && JSON.parse(previous).reclaimedAt;
			return JSON.stringify({
				reclaimedAt,
				cutoff: intent.cutoff,
				state: intent.state,
				removed,
			});
		};
		const result = await this.journal.execute(
			{
				kind: "redis.trim",
				target,
				contract: JSON.stringify([this.retention.receipt.revision, maxEntries]),
				expectedRevision,
			},
			{
				capture: async () => {
					const revision = await this.retention.membershipRevision();
					const limit = await this.evidenceCutoff(topic, revision, read);
					return JSON.stringify(
						await this.retention.inspectTrim(
							topic,
							revision,
							maxEntries,
							limit,
						),
					);
				},
				apply: submit,
				reconcile: submit,
			},
		);
		const { cutoff, state, removed }: RedisTrimResult = JSON.parse(result);
		return { cutoff, state, removed };
	}
}

function requireSpan(field: string, maxEntries: number) {
	if (
		!Number.isSafeInteger(maxEntries) ||
		maxEntries < 1 ||
		maxEntries > MAX_SPAN
	)
		throw new InvalidFlumeConfigurationError(
			field,
			`an integer from 1 through ${MAX_SPAN}`,
		);
}
