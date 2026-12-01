import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
	Flume,
	JsonCodec,
	LoggingProbe,
	PublishOutcomeError,
	SystemClock,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { addressFor, natsReplayAddress } from "@joaofnds/flume-nats";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { natsAdmin, natsRuntime } from "../benchmark/bench-endpoints";
import {
	declarationFor,
	openBroker,
	provisionNats,
} from "../benchmark/bench-topology";
import { reportFailure } from "./failure-report";
import {
	readReplicatedDurable,
	readSurvivingWorkload,
} from "./jetstream-workload-history";
import { attachedWorkloadProject, eventually } from "./local-broker-lab";
import { CutIngress } from "./workload-cut-ingress";
import { environment } from "./workload-environment";
import { bounded, WorkloadFleet } from "./workload-fleet";
import { workloadFrame } from "./workload-frame";
import { Inputs, payload, workloads } from "./workload-inputs";
import { type Outcome, WorkloadLedger } from "./workload-ledger";
import { openOracle } from "./workload-oracle";

const nodes = ["nats-a", "nats-b", "nats-c"];
const recoveryLimitMs = 300000;
const digest = (values: readonly unknown[]) =>
	createHash("sha256").update(JSON.stringify(values)).digest("hex");

async function observeBefore<T>(
	deadline: number,
	healthy: () => void,
	read: () => Promise<T>,
) {
	for (;;) {
		healthy();
		try {
			return await read();
		} catch (error) {
			if (performance.now() >= deadline) throw error;
			await delay(150);
		}
	}
}

async function run() {
	assert.equal(process.env.FLUME_WORKLOAD_PROFILE, "replicated");
	const kind = process.env.FLUME_WORKLOAD_KIND;
	assert.ok(kind === "jobs" || kind === "events");
	const repetition = Number(process.env.FLUME_FAILOVER_REPETITION);
	assert.ok(repetition === 1 || repetition === 2);
	const seed =
		Number(process.env.FLUME_WORKLOAD_SEED ?? 370067) + repetition - 1;
	assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff);
	const config = workloads[kind];
	const { compose, docker, port } = await attachedWorkloadProject();
	const peers = await Promise.all(nodes.map((node) => port(node, 4222)));
	assert.deepEqual(peers, process.env.FLUME_BENCH_NATS_PEERS?.split(","));
	assert.ok(
		new URL(natsAdmin.servers).host === peers[0],
		"NATS address differs from published service port",
	);
	const declaration = declarationFor([
		{
			name: kind,
			subscriptions: config.effects.map((name) => ({
				name,
				startFrom: "beginning",
				...(kind === "events" && {
					execution: { workload: "service-event" as const },
				}),
			})),
		},
	]);
	const manifest = new TopologyManifest(declaration);
	const topic = new Topic(kind);
	const stream = addressFor(topic, manifest.generation).stream.name;
	await using cleanup = new AsyncDisposableStack();
	const directory = await mkdtemp(join(tmpdir(), "flume-jetstream-cut-"));
	cleanup.defer(() => rm(directory, { recursive: true, force: true }));
	// The killed node restarts on a new host port, so an admin connection pinned to it never returns.
	const admin = {
		...natsAdmin,
		servers: peers,
		ignoreClusterUpdates: true,
		reconnectTimeWait: 100,
	};
	const fixture = await provisionNats(
		declaration,
		natsRuntime,
		admin,
		768 * 1024 ** 2,
		256 * 1024 ** 2,
	);
	cleanup.defer(() => fixture.close());
	assert.equal(fixture.deployment.system, "nats");
	const connection = await connect(admin);
	cleanup.defer(() => connection.close());
	const manager = await jetstreamManager(connection, { timeout: 1500 });
	const health = async (unavailable?: string) => {
		const { config, state, cluster } = await manager.streams.info(stream);
		assert.equal(config.num_replicas, 3);
		assert.ok(
			cluster?.leader &&
				nodes.includes(cluster.leader) &&
				cluster.leader !== unavailable,
		);
		const current = (cluster.replicas ?? [])
			.filter((r) => r.current && !r.offline && r.name !== unavailable)
			.map((r) => r.name);
		assert.equal(
			new Set([cluster.leader, ...current]).size,
			unavailable ? 2 : 3,
		);
		assert.ok(current.every((name) => nodes.includes(name)));
		return {
			leader: cluster.leader,
			head: state.last_seq,
			current,
			replicas: config.num_replicas,
		};
	};
	const durables = async (floor?: number) =>
		Object.fromEntries(
			await Promise.all(
				manifest.topics[0].subscriptions.map(async (member) => {
					const replay = natsReplayAddress(member, manifest.generation);
					const [live, replayed] = await Promise.all([
						readReplicatedDurable(
							manager,
							stream,
							replay.durable,
							floor,
							nodes,
						),
						readReplicatedDurable(
							manager,
							replay.stream.name,
							replay.durable,
							0,
							nodes,
						),
					]);
					return [member.name, { live, replay: replayed }];
				}),
			),
		);
	const initial = await eventually(() => health());
	assert.equal(initial.head, 0);
	const leader = initial.leader;
	const peer = nodes.find((n) => n !== leader);
	assert.ok(peer);
	const servers = peers[nodes.indexOf(peer)];
	// Keep client sockets on a surviving server so this cut specifically tests replicated leadership.
	const deployment = {
		...fixture.deployment,
		runtime: { ...natsRuntime, servers },
	};
	const inputs = new Inputs(kind, seed);
	const oracle = await eventually(() =>
		openOracle(deployment, true, (frame) => workloadFrame(frame, inputs), {
			...natsAdmin,
			servers,
		}),
	);
	cleanup.defer(() => oracle.close());
	const ledger = new WorkloadLedger(config.effects);
	const fleet = new WorkloadFleet(ledger, directory, kind);
	cleanup.defer(() => fleet.close());
	await fleet.start(deployment, seed);
	assert.equal(fleet.pids.length, 4);
	const producer = openBroker(deployment, 4);
	cleanup.defer(() => producer.close());
	await producer.connect();
	const app = new Flume({
		namespace: "ingress",
		broker: producer,
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe: new LoggingProbe({ info() {}, warn() {}, error() {} }),
	});
	const sample = async (deadline: number, healthy: () => void) => {
		const result = await observeBefore(deadline, healthy, () =>
			oracle.sample(),
		);
		ledger.observe(result, performance.now());
		assert.equal(result.parked, 0);
		assert.equal(result.replay, 0);
	};
	await sample(performance.now() + 30000, () => {});
	assert.equal(ledger.records, 0);
	const container = await compose("ps", "-q", leader);
	assert.match(container, /^[0-9a-f]{12,64}$/);
	const inspectState = () =>
		docker(
			"inspect",
			"--format",
			"{{.State.Running}} {{.State.ExitCode}}",
			container,
		);
	assert.equal(await inspectState(), "true 0");
	const host = environment();
	let issueError: unknown;
	const timed = new CutIngress(config.rate);
	const started = timed.started;
	let ingressDeadline = started + 30000;
	let peakPendingOffers = 0;
	const ingress = (async () => {
		const pending = new Set<Promise<void>>();
		const maxConcurrent = config.rate * 2;
		try {
			while (await timed.next()) {
				if (pending.size >= maxConcurrent) await Promise.race(pending);
				assert.ok(
					performance.now() < ingressDeadline,
					"ingress deadline expired",
				);
				const ordinal = ledger.offers.length + 1;
				const body = payload(ordinal, inputs.at(ordinal).bytes);
				const id = ledger.offer(timed.record());
				const call = app
					.emitEncoded(kind, body, {
						id: String(id),
					})
					.then(
						() => ledger.outcome(id, performance.now(), "confirmed"),
						(cause) => {
							if (!(cause instanceof PublishOutcomeError)) throw cause;
							ledger.outcome(id, performance.now(), cause.outcome);
						},
					)
					.catch((cause) => {
						issueError = cause;
					});
				pending.add(call);
				peakPendingOffers = Math.max(peakPendingOffers, pending.size);
				void call.finally(() => pending.delete(call));
				if (issueError || fleet.error) throw issueError ?? fleet.error;
			}
		} finally {
			await bounded(
				Promise.all(pending),
				12000,
				"failover publishes did not retire",
			);
		}
	})().catch((cause) => {
		issueError = cause;
	});
	const healthy = () => {
		if (issueError || fleet.error) throw issueError ?? fleet.error;
	};
	let killed = false;
	try {
		await eventually(async () => {
			healthy();
			await sample(ingressDeadline, healthy);
			assert.ok(
				ledger.offers.length >= config.rate / 2 &&
					[...ledger.effects.values()].every((e) => e.prefix > 0),
			);
		});
		const beforeDurables = await durables();
		const before = await eventually(() => health());
		assert.equal(before.leader, leader);
		assert.ok(before.head > 0);
		const offersBeforeCut = ledger.offers.length;
		const injectedAt = performance.now();
		const readerObservation = fleet.observeNatsCut(injectedAt);
		const deadline = injectedAt + recoveryLimitMs;
		ingressDeadline = deadline;
		killed = true;
		await compose("kill", "-s", "SIGKILL", leader);
		assert.equal(await inspectState(), "false 137");
		const deadAt = performance.now();
		const firstPostCutId = ledger.offers.length + 1;
		const quorum = await observeBefore(deadline, healthy, () => health(leader));
		const quorumObservedMs = Math.ceil(performance.now() - injectedAt);
		const witnesses = new Map<
			string,
			{
				id: number;
				position: string;
				hostCommittedMs: number;
				nativeObservedMs: number;
				elapsedMs: number;
			}
		>();
		const recover = async () => {
			healthy();
			await sample(deadline, healthy);
			for (const [scope, e] of ledger.effects) {
				if (witnesses.has(scope)) continue;
				for (const row of ledger.native) {
					const offer = ledger.offers[row.id - 1],
						settled = e.settled.get(row.id),
						commit = offer && e.commitAt(row.id, offer.start);
					if (
						row.id < firstPostCutId ||
						offer?.outcome !== "confirmed" ||
						offer.start < deadAt ||
						settled === undefined ||
						commit === undefined
					)
						continue;
					const hostCommittedMs = Math.ceil(commit - injectedAt);
					const nativeObservedMs = Math.ceil(settled - injectedAt);
					const elapsedMs = Math.max(hostCommittedMs, nativeObservedMs);
					if (elapsedMs >= (witnesses.get(scope)?.elapsedMs ?? Infinity))
						continue;
					witnesses.set(scope, {
						id: row.id,
						position: row.position,
						hostCommittedMs,
						nativeObservedMs,
						elapsedMs,
					});
				}
			}
		};
		while (witnesses.size < config.effects.length) {
			await recover();
			assert.ok(
				performance.now() < deadline,
				"no independently settled confirmed post-cut input for each scope within five minutes",
			);
			if (witnesses.size < config.effects.length) await delay(50);
		}
		timed.stop();
		await ingress;
		healthy();
		const pacing = {
			...timed.report(producer.publishWindow.limits.maxCount),
			triggerOffsetMs: injectedAt - started,
		};
		const drainDeadline = performance.now() + config.backlogMs;
		while (true) {
			await sample(drainDeadline, healthy);
			healthy();
			if (ledger.drained()) break;
			assert.ok(
				performance.now() < drainDeadline,
				"native failover cohort did not reconcile",
			);
			await delay(50);
		}
		const settledCohortMs = Math.ceil(performance.now() - injectedAt);
		assert.equal(await inspectState(), "false 137");
		const retained = await eventually(() => health(leader));
		assert.equal(retained.head, ledger.native.length);
		const { rows: retainedRows, readRetry } = await readSurvivingWorkload(
			deployment,
			servers,
			ledger.native,
			inputs,
			kind === "jobs" && repetition === 1,
		);
		const confirmed = new Set<number>();
		const counts: Record<Outcome, number> = {
			confirmed: 0,
			refused: 0,
			rejected: 0,
			unknown: 0,
		};
		const outcomes = ledger.offers.map((offer, i) => {
			assert.ok(offer.outcome);
			counts[offer.outcome]++;
			if (offer.outcome === "confirmed") confirmed.add(i + 1);
			return offer.outcome;
		});
		const ids = new Set(retainedRows.map((r) => r.id));
		const missingConfirmed = [...confirmed].filter((id) => !ids.has(id)).length;
		assert.equal(missingConfirmed, 0);
		const effectsByScope: Record<string, number> = {},
			firstConfirmedByScopeMs: Record<string, number> = {},
			nativeFloors: Record<string, number> = {},
			durableReceiptDigests: Record<string, string> = {};
		let duplicateEffects = 0;
		for (const member of manifest.topics[0].subscriptions) {
			const scope = member.name;
			ledger.reconcile(scope, fleet.dbPath(scope));
			const db = new DatabaseSync(fleet.dbPath(scope), { readOnly: true });
			let rows: number[];
			try {
				rows = db
					.prepare("SELECT id FROM completed ORDER BY id")
					.all()
					.map((r) => Number(r.id));
			} finally {
				db.close();
			}
			duplicateEffects += rows.length - new Set(rows).size;
			effectsByScope[scope] = rows.filter((id) => confirmed.has(id)).length;
			durableReceiptDigests[scope] = digest(rows);
			assert.equal(effectsByScope[scope], counts.confirmed);
			const position = await manager.consumers.info(
				stream,
				natsReplayAddress(member, manifest.generation).durable,
			);
			nativeFloors[scope] = position.ack_floor.stream_seq;
			assert.equal(nativeFloors[scope], retained.head);
			assert.equal(position.num_ack_pending, 0);
			const witness = witnesses.get(scope);
			assert.ok(witness && witness.elapsedMs <= recoveryLimitMs);
			firstConfirmedByScopeMs[scope] = witness.elapsedMs;
		}
		assert.equal(duplicateEffects, 0);
		assert.equal(await inspectState(), "false 137");
		await compose("start", leader);
		const restored = await eventually(() => health());
		assert.equal(restored.head, retained.head);
		const restoredDurables = await durables(retained.head);
		killed = false;
		const sourcePositions = retainedRows.map((r) => [r.position, r.id]);
		await fleet.close();
		fleet.assertHealthy();
		console.log(
			JSON.stringify({
				type: "workload-failover",
				adapter: "nats",
				kind,
				repetition,
				generation: manifest.generation,
				durationMs: Math.ceil(performance.now() - started),
				peakPendingOffers,
				pacing,
				recoveryClock: {
					processDeathDetectedMs: deadAt - injectedAt,
					dependencyAvailableMs: quorumObservedMs,
					fullyDrainedMs: settledCohortMs,
					reader: readerObservation(),
				},
				frameDigestSha256: digest(
					ledger.native.map((r) => [r.position, r.frameSha256]),
				),
				survivingFrameDigestSha256: digest(
					retainedRows.map((r) => [r.position, r.frameSha256]),
				),
				node: process.versions.node,
				seed,
				offeredRate: config.rate,
				offered: ledger.offers.length,
				...counts,
				missingConfirmed,
				duplicateEffects,
				effectsByScope,
				firstConfirmedByScopeMs,
				physicalRecords: ledger.native.length,
				nativeLogicalIds: ids.size,
				nativeFloors,
				sentinelsByScope: Object.fromEntries(witnesses),
				nativeSettledByScope: Object.fromEntries(
					[...ledger.effects].map(([scope, e]) => [
						scope,
						[...confirmed].filter((id) => e.settled.has(id)).length,
					]),
				),
				outcomesByOrdinal: outcomes,
				sourcePositions,
				...(readRetry && { readRetry }),
				durableReceiptDigests,
				retainedUnknownIds: [...ids].filter(
					(id) => outcomes[id - 1] === "unknown",
				),
				cut: {
					oldLeader: leader,
					newLeader: retained.leader,
					beforeHead: before.head,
					quorumHead: quorum.head,
					restoredHead: restored.head,
					retainedHead: retained.head,
					beforeCurrentReplicas: before.current.length,
					quorumCurrentReplicas: retained.current.length,
					restoredCurrentReplicas: restored.current.length,
					beforeDurables,
					restoredDurables,
					quorumObservedMs,
					settledCohortMs,
					offersBeforeCut,
					offersWhileDown: ledger.offers.length - firstPostCutId + 1,
					firstPostCutId,
					exitCode: 137,
					survivingEndpoint: peer,
				},
				environment: host,
				brokerVersion: connection.info?.version,
				replicas: before.replicas,
				workerReplicas: fleet.pids.length,
			}),
		);
	} finally {
		timed.stop();
		await ingress;
		if (killed) await compose("start", leader);
	}
}
void run().catch(reportFailure);
