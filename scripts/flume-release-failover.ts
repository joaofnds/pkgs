import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { offerPacing } from "../packages/flume-bench/qualification/workload-pacing.ts";
import {
	verifyMeasuredEnvironment,
	type WorkloadSample,
} from "./flume-release-workload.ts";

interface RestoredDurable {
	stream: string;
	durable: string;
	leader: string;
	currentFollowers: string[];
	floor: number;
	pending: number;
	ackPending: number;
}

type DurablesByScope = Record<
	string,
	{ live: RestoredDurable; replay: RestoredDurable }
>;
interface RedisIdentity {
	runId: string;
	role: string;
	replicas: number;
	masterLink?: string;
}

export interface WorkloadFailoverEvidence {
	generation: string;
	pacing: WorkloadSample["pacing"];
	recoveryClock: {
		processDeathDetectedMs: number;
		dependencyAvailableMs: number;
		fullyDrainedMs: number;
		reader: { status: string; observedMs: number | null };
	};
	frameDigestSha256?: string;
	survivingFrameDigestSha256?: string;
	durationMs?: number;
	environment: WorkloadSample["artifact"];
	type: string;
	node: string;
	adapter: string;
	kind: string;
	repetition: number;
	seed: number;
	brokerVersion: string;
	replicas: number;
	offeredRate: number;
	offered: number;
	confirmed: number;
	refused: number;
	rejected: number;
	unknown: number;
	missingConfirmed: number;
	duplicateEffects: number;
	physicalRecords: number;
	workerReplicas: number;
	nativeFloors?: Record<string, number>;
	readRetry?: {
		completedBeforeReadFailure: number;
		firstRetriedPosition: string;
		verifiedThrough: string;
	};
	nativeLogicalIds: number;
	sourcePositions: [string, number][];
	outcomesByOrdinal: ("confirmed" | "refused" | "rejected" | "unknown")[];
	durableReceiptDigests: Record<string, string>;
	effectsByScope: Record<string, number>;
	nativeSettledByScope: Record<string, number>;
	firstConfirmedByScopeMs: Record<string, number>;
	sentinelsByScope: Record<
		string,
		{
			id: number;
			position: string;
			elapsedMs: number;
			nativeObservedMs: number;
			hostCommittedMs: number;
		}
	>;
	cut: {
		offersBeforeCut: number;
		offersWhileDown: number;
		firstPostCutId: number;
		beforeDurables?: DurablesByScope;
		restoredDurables?: Record<
			string,
			{ live: RestoredDurable; replay: RestoredDurable }
		>;
		quorumObservedMs?: number;
		settledCohortMs?: number;
		postRepairSentinelId?: number;
		activePrimary?: RedisIdentity;
		restoredReplica?: RedisIdentity;
		originalPrimary?: RedisIdentity;
		promotedCandidate?: RedisIdentity;
		primaryAtTrigger?: RedisIdentity;
		partitionedReplica?: RedisIdentity;
		atPromotion?: RedisIdentity;
		oldAof?: RedisIdentity;
		primaryVolume?: string;
		promotedVolume?: string;
		oldPrincipalDeniedOnBoth?: boolean;
		restoredReplicaOnline?: boolean;
		freshPrincipal?: boolean;
		oldLeader?: string;
		newLeader?: string;
		beforeHead?: number;
		quorumHead?: number;
		retainedHead?: number;
		restoredHead?: number;
		beforeCurrentReplicas?: number;
		quorumCurrentReplicas?: number;
		restoredCurrentReplicas?: number;
		exitCode?: number;
	};
	rpo?: {
		missingConfirmedOnPromotion: number;
		unknownPresentOnPromotion: number;
		primaryOnlyIds: number[];
		oldAofRecords: number;
		promotedRecordsBeforeRepair: number;
		oldAofFrontier: string;
		replicaFrontier: string;
		recoveredFromOldAofIds: number[];
	};
}

function whole(n: unknown, minimum = 0): n is number {
	return typeof n === "number" && Number.isSafeInteger(n) && n >= minimum;
}

function verifyPartition(cut: WorkloadFailoverEvidence["cut"]) {
	const {
		originalPrimary,
		primaryAtTrigger,
		promotedCandidate,
		partitionedReplica,
		atPromotion,
		oldAof,
	} = cut;
	assert.ok(
		originalPrimary &&
			primaryAtTrigger &&
			promotedCandidate &&
			partitionedReplica &&
			atPromotion &&
			oldAof,
	);
	for (const identity of [originalPrimary, promotedCandidate, oldAof])
		assert.match(identity.runId, /^[a-f0-9]{40}$/);
	assert.equal(
		new Set([originalPrimary.runId, promotedCandidate.runId, oldAof.runId])
			.size,
		3,
	);
	assert.equal(originalPrimary.role, "master");
	assert.equal(originalPrimary.replicas, 1);
	assert.equal(promotedCandidate.role, "slave");
	assert.equal(primaryAtTrigger.runId, originalPrimary.runId);
	assert.equal(primaryAtTrigger.replicas, 0);
	assert.equal(partitionedReplica.runId, promotedCandidate.runId);
	assert.equal(partitionedReplica.masterLink, "down");
	assert.equal(atPromotion.runId, promotedCandidate.runId);
	assert.equal(atPromotion.role, "master");
	assert.ok(
		cut.primaryVolume &&
			cut.promotedVolume &&
			cut.primaryVolume !== cut.promotedVolume,
	);
	assert.equal(cut.oldPrincipalDeniedOnBoth, true);
	assert.equal(cut.restoredReplicaOnline, true);
	assert.equal(cut.freshPrincipal, true);
	assert.equal(cut.activePrimary?.runId, atPromotion.runId);
	assert.equal(cut.activePrimary?.role, "master");
	assert.equal(cut.activePrimary.replicas, 1);
	assert.equal(cut.restoredReplica?.runId, oldAof.runId);
	assert.equal(cut.restoredReplica?.role, "slave");
	assert.equal(cut.restoredReplica.masterLink, "up");
}

function verifyDurableMembership(
	members: DurablesByScope | undefined,
	scopes: string[],
	restoredHead?: number,
) {
	assert.ok(members);
	assert.deepEqual(Object.keys(members).sort(), scopes);
	const durableIds = new Set<string>();
	for (const scope of scopes) {
		const live: RestoredDurable = members[scope].live;
		const replay: RestoredDurable = members[scope].replay;
		assert.ok(live && replay && live.stream !== replay.stream);
		for (const route of [live, replay]) {
			assert.ok(route.stream && route.durable);
			const id = JSON.stringify([route.stream, route.durable]);
			assert.ok(
				!durableIds.has(id),
				"each route must have independent durable evidence",
			);
			durableIds.add(id);
			assert.deepEqual([route.leader, ...route.currentFollowers].sort(), [
				"nats-a",
				"nats-b",
				"nats-c",
			]);
			assert.ok(
				whole(route.floor) && whole(route.pending) && whole(route.ackPending),
			);
			if (restoredHead !== undefined) {
				assert.equal(route.pending, 0);
				assert.equal(route.ackPending, 0);
			}
		}
		if (restoredHead !== undefined) assert.equal(live.floor, restoredHead);
		assert.equal(replay.floor, 0);
	}
}

type Measurement = Partial<WorkloadFailoverEvidence>;

function verifyCutTiming(row: Measurement, redis: boolean) {
	const { pacing, cut, recoveryClock } = row;
	assert.ok(
		pacing &&
			cut &&
			recoveryClock &&
			whole(row.offered, 1) &&
			whole(row.offeredRate, 1),
	);
	const { startMs, endMs, triggerOffsetMs, offerOffsetsMs, ...reported } =
		pacing;
	assert.equal(startMs, 0);
	assert.ok(
		typeof endMs === "number" &&
			typeof triggerOffsetMs === "number" &&
			Array.isArray(offerOffsetsMs),
	);
	assert.ok(
		Number.isFinite(endMs) && endMs > triggerOffsetMs && triggerOffsetMs >= 0,
	);
	assert.equal(offerOffsetsMs.length, row.offered - (redis ? 1 : 0));
	assert.ok(
		offerOffsetsMs.every(
			(ms, i) =>
				Number.isFinite(ms) &&
				ms >= 0 &&
				ms < endMs &&
				(i === 0 || ms >= offerOffsetsMs[i - 1]),
		),
	);
	const planned = Math.ceil(endMs / (1000 / row.offeredRate));
	const pacingProof = offerPacing(
		offerOffsetsMs,
		0,
		row.offeredRate,
		planned,
		64,
	);
	assert.deepEqual(reported, pacingProof);
	assert.ok(
		pacingProof.valid,
		"invalid offered load during primary or leader loss",
	);
	const {
		processDeathDetectedMs,
		dependencyAvailableMs,
		fullyDrainedMs,
		reader,
	} = recoveryClock;
	assert.ok(
		Number.isFinite(processDeathDetectedMs) && processDeathDetectedMs >= 0,
	);
	assert.ok(
		Number.isFinite(dependencyAvailableMs) &&
			dependencyAvailableMs >= processDeathDetectedMs,
	);
	assert.ok(
		Number.isFinite(fullyDrainedMs) && fullyDrainedMs >= dependencyAvailableMs,
	);
	assert.ok(
		reader &&
			(redis
				? ["disconnect-observed", "ready-observed"]
				: ["topology-unavailable", "no-topology-interruption-observed"]
			).includes(reader.status),
	);
	if (reader.status === "no-topology-interruption-observed")
		assert.equal(reader.observedMs, null);
	else
		assert.ok(
			typeof reader.observedMs === "number" &&
				Number.isFinite(reader.observedMs) &&
				reader.observedMs >= 0 &&
				reader.observedMs <= fullyDrainedMs,
		);
	assert.equal(
		offerOffsetsMs.filter((at) => at <= triggerOffsetMs).length,
		cut.offersBeforeCut,
	);
	assert.equal(
		offerOffsetsMs.filter(
			(at) => at <= triggerOffsetMs + processDeathDetectedMs,
		).length + 1,
		cut.firstPostCutId,
	);
}

function verifyNativeCohort(row: Measurement, redis: boolean) {
	const { offered, confirmed, refused, rejected, unknown, cut } = row;
	assert.ok(
		whole(offered, 1) &&
			whole(confirmed, 1) &&
			whole(refused) &&
			whole(rejected) &&
			whole(unknown),
	);
	assert.equal(confirmed + refused + rejected + unknown, offered);
	assert.equal(row.missingConfirmed, 0);
	assert.equal(row.duplicateEffects, 0);
	assert.ok(
		cut && whole(cut.offersBeforeCut, 1) && whole(cut.offersWhileDown, 1),
	);
	assert.ok(cut.offersBeforeCut + cut.offersWhileDown <= offered);
	assert.equal(cut.exitCode, 137);
	assert.ok(
		whole(cut.firstPostCutId, cut.offersBeforeCut + 1) &&
			cut.firstPostCutId <= offered,
	);
	assert.equal(row.workerReplicas, 4);
	const outcomes = row.outcomesByOrdinal,
		positions = row.sourcePositions;
	assert.ok(outcomes && positions);
	assert.equal(outcomes.length, offered);
	for (const label of ["confirmed", "rejected", "refused", "unknown"] as const)
		assert.equal(
			outcomes.filter((outcome) => outcome === label).length,
			row[label],
		);
	const byPosition = new Map(positions);
	assert.equal(byPosition.size, positions.length);
	assert.equal(row.physicalRecords, positions.length);
	const ids = new Set(byPosition.values());
	assert.equal(row.nativeLogicalIds, ids.size);
	for (const [position, id] of positions) {
		assert.match(position, redis ? /^\d+-\d+$/ : /^[1-9]\d*$/);
		assert.ok(whole(id, 1) && id <= offered);
		assert.ok(
			outcomes[id - 1] === "confirmed" || outcomes[id - 1] === "unknown",
		);
	}
	for (const [index, outcome] of outcomes.entries())
		if (outcome === "confirmed") assert.ok(ids.has(index + 1));
	const receiptDigest = createHash("sha256")
		.update(JSON.stringify([...ids].sort((a, b) => a - b)))
		.digest("hex");
	return {
		cut,
		positions,
		outcomes,
		confirmed,
		unknown,
		byPosition,
		receiptDigest,
	};
}

type NativeCohort = ReturnType<typeof verifyNativeCohort>;

function verifyScopeEvidence(
	row: Measurement,
	{ cut, confirmed, outcomes, byPosition, receiptDigest }: NativeCohort,
	scopes: string[],
) {
	for (const evidence of [
		row.effectsByScope,
		row.nativeSettledByScope,
		row.firstConfirmedByScopeMs,
		row.sentinelsByScope,
		row.durableReceiptDigests,
	]) {
		assert.ok(evidence);
		assert.deepEqual(Object.keys(evidence).sort(), scopes);
	}
	const availableMs = row.recoveryClock?.dependencyAvailableMs;
	assert.ok(typeof availableMs === "number");
	for (const scope of scopes) {
		assert.equal(row.effectsByScope?.[scope], confirmed);
		assert.equal(row.nativeSettledByScope?.[scope], confirmed);
		const ms = row.firstConfirmedByScopeMs?.[scope];
		assert.ok(
			typeof ms === "number" && Number.isFinite(ms) && ms >= 0 && ms <= 300000,
		);
		assert.ok(
			ms - availableMs <= 60000,
			`${scope} settled its first effect more than 60 s after the broker was available`,
		);
		const sentinel = row.sentinelsByScope?.[scope];
		assert.equal(row.durableReceiptDigests?.[scope], receiptDigest);
		assert.ok(sentinel && whole(sentinel.id, cut.firstPostCutId));
		assert.equal(outcomes[sentinel.id - 1], "confirmed");
		assert.equal(byPosition.get(sentinel.position), sentinel.id);
		assert.ok(
			whole(sentinel.hostCommittedMs) && whole(sentinel.nativeObservedMs),
		);
		assert.equal(
			sentinel.elapsedMs,
			Math.max(sentinel.hostCommittedMs, sentinel.nativeObservedMs),
		);
		assert.equal(sentinel.elapsedMs, ms);
		assert.ok(row.recoveryClock && ms <= row.recoveryClock.fullyDrainedMs);
	}
}

function verifyRedisLoss(
	row: Measurement,
	{ cut, confirmed, unknown, positions, outcomes }: NativeCohort,
	scopes: string[],
) {
	verifyPartition(cut);
	const loss = row.rpo;
	assert.ok(
		loss &&
			whole(loss.missingConfirmedOnPromotion, 1) &&
			loss.missingConfirmedOnPromotion <= confirmed,
	);
	assert.ok(
		whole(loss.unknownPresentOnPromotion) &&
			loss.unknownPresentOnPromotion <= unknown,
	);
	assert.ok(
		whole(loss.promotedRecordsBeforeRepair) &&
			whole(loss.oldAofRecords, loss.promotedRecordsBeforeRepair + 1),
	);
	assert.equal(loss.oldAofRecords + 1, positions.length);
	const promotedPrefix = positions.slice(0, loss.promotedRecordsBeforeRepair);
	const oldSuffix = positions.slice(
		loss.promotedRecordsBeforeRepair,
		loss.oldAofRecords,
	);
	assert.equal(promotedPrefix.at(-1)?.[0] ?? "0-0", loss.replicaFrontier);
	assert.equal(oldSuffix.at(-1)?.[0], loss.oldAofFrontier);
	assert.equal(
		promotedPrefix.filter(([, id]) => outcomes[id - 1] === "unknown").length,
		loss.unknownPresentOnPromotion,
	);
	assert.deepEqual(
		oldSuffix.map(([, id]) => id),
		loss.primaryOnlyIds,
	);
	assert.ok(
		whole(cut.postRepairSentinelId, cut.firstPostCutId + cut.offersWhileDown),
	);
	assert.equal(positions.at(-1)?.[1], cut.postRepairSentinelId);
	for (const scope of scopes)
		assert.equal(row.sentinelsByScope?.[scope].id, cut.postRepairSentinelId);
	const original = new Set(loss.primaryOnlyIds),
		recovered = new Set(loss.recoveredFromOldAofIds);
	assert.equal(original.size, loss.primaryOnlyIds.length);
	assert.equal(recovered.size, loss.recoveredFromOldAofIds.length);
	assert.equal(
		[...original].filter((id) => outcomes[id - 1] === "confirmed").length,
		loss.missingConfirmedOnPromotion,
	);
	assert.deepEqual(recovered, original);
}

function verifyElection(
	row: Measurement,
	{ cut, positions }: NativeCohort,
	scopes: string[],
) {
	assert.ok(cut.oldLeader && cut.newLeader && cut.oldLeader !== cut.newLeader);
	assert.deepEqual(
		[
			cut.beforeCurrentReplicas,
			cut.quorumCurrentReplicas,
			cut.restoredCurrentReplicas,
		],
		[2, 1, 2],
	);
	for (const leader of [cut.oldLeader, cut.newLeader])
		assert.ok(leader && ["nats-a", "nats-b", "nats-c"].includes(leader));
	for (const [i, [position]] of positions.entries())
		assert.equal(position, String(i + 1));
	assert.equal(cut.retainedHead, row.physicalRecords);
	verifyDurableMembership(cut.beforeDurables, scopes);
	verifyDurableMembership(cut.restoredDurables, scopes, cut.retainedHead);
	for (const scope of scopes) {
		for (const route of ["live", "replay"] as const) {
			const before = cut.beforeDurables?.[scope][route],
				after = cut.restoredDurables?.[scope][route];
			assert.ok(before && after);
			assert.equal(after.stream, before.stream);
			assert.equal(after.durable, before.durable);
		}
	}
	assert.match(row.frameDigestSha256 ?? "", /^[a-f0-9]{64}$/);
	assert.equal(row.survivingFrameDigestSha256, row.frameDigestSha256);
	assert.ok(whole(cut.quorumObservedMs) && cut.quorumObservedMs <= 300000);
	assert.ok(
		whole(cut.settledCohortMs) && whole(row.durationMs, cut.settledCohortMs),
	);
	for (const scope of scopes)
		assert.ok(
			(row.firstConfirmedByScopeMs?.[scope] ?? Infinity) <= cut.settledCohortMs,
		);
	assert.deepEqual(Object.keys(row.nativeFloors ?? {}).sort(), scopes);
	for (const scope of scopes)
		assert.equal(row.nativeFloors?.[scope], cut.retainedHead);
	if (row.kind === "jobs" && row.repetition === 1) {
		assert.deepEqual(row.readRetry, {
			completedBeforeReadFailure: 8,
			firstRetriedPosition: "1",
			verifiedThrough: String(cut.retainedHead),
		});
	}
	assert.ok(
		whole(cut.beforeHead, 1) &&
			whole(cut.quorumHead, cut.beforeHead) &&
			whole(cut.retainedHead, Math.max(cut.beforeHead + 1, cut.quorumHead)),
	);
	assert.equal(cut.restoredHead, cut.retainedHead);
}

export function verifyWorkloadFailovers(
	node: string,
	rows: Partial<WorkloadFailoverEvidence>[],
	archives: { name: string; version: string }[],
) {
	const measurements = rows.filter((row) => row.type === "workload-failover");
	assert.equal(
		measurements.length,
		8,
		"two failovers per workload and adapter",
	);
	const generations = new Set<string>();
	const matchedSeeds = new Map<number, number>();
	for (const adapter of ["redis", "nats"]) {
		for (const kind of ["jobs", "events"]) {
			const cases = measurements.filter(
				(r) => r.node === node && r.adapter === adapter && r.kind === kind,
			);
			assert.deepEqual(cases.map((r) => r.repetition).sort(), [1, 2]);
			for (const row of cases) {
				const redis = adapter === "redis",
					scopes = kind === "jobs" ? ["complete"] : ["audit", "ship"];
				assert.ok(whole(row.seed) && row.seed <= 0xffffffff);
				assert.ok(row.repetition !== undefined);
				const pairedSeed = matchedSeeds.get(row.repetition);
				if (pairedSeed !== undefined) assert.equal(pairedSeed, row.seed);
				matchedSeeds.set(row.repetition, row.seed);
				assert.match(
					row.generation ?? "",
					/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/,
				);
				assert.ok(
					row.generation && !generations.has(row.generation),
					"each cut needs a fresh deployment",
				);
				generations.add(row.generation);
				verifyMeasuredEnvironment(row.environment, node, archives);
				assert.deepEqual(
					row.environment,
					measurements[0].environment,
					"loaded cuts must run on the same host, artifacts and harness",
				);
				assert.equal(row.offeredRate, kind === "jobs" ? 100 : 200);
				assert.equal(row.brokerVersion, redis ? "8.10.3" : "2.15.3");
				assert.equal(row.replicas, redis ? 2 : 3);
				verifyCutTiming(row, redis);
				const cohort = verifyNativeCohort(row, redis);
				verifyScopeEvidence(row, cohort, scopes);
				if (redis) verifyRedisLoss(row, cohort, scopes);
				else verifyElection(row, cohort, scopes);
			}
		}
	}
}
