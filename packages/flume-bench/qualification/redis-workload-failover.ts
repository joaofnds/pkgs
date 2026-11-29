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
	TopologyManifest,
} from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { RedisAddresses, RedisTopologyAdmin } from "@joaofnds/flume-redis";
import { RedisTopologyOperator } from "@joaofnds/flume-redis/operator";
import { declarationFor, openBroker } from "../benchmark/bench-topology";
import { eventually } from "./local-broker-lab";
import {
	barrier,
	type Client,
	connect,
	denyOld,
	inventory,
	openLab,
	profile,
	runtime,
} from "./redis-workload-failover-lab";
import { CutIngress } from "./workload-cut-ingress";
import { environment } from "./workload-environment";
import { bounded, WorkloadFleet } from "./workload-fleet";
import { Inputs, payload, workloads } from "./workload-inputs";
import { type Outcome, WorkloadLedger } from "./workload-ledger";

async function run() {
	const kind = process.env.FLUME_WORKLOAD_KIND,
		repetition = Number(process.env.FLUME_FAILOVER_REPETITION);
	assert.ok(kind === "jobs" || kind === "events");
	assert.ok(repetition === 1 || repetition === 2);
	assert.equal(process.env.FLUME_WORKLOAD_PROFILE, "replicated");
	const seed =
		Number(process.env.FLUME_WORKLOAD_SEED ?? 370067) + repetition - 1;
	assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff);
	const config = workloads[kind],
		scopes = config.effects,
		inputs = new Inputs(kind, seed);
	const declaration = declarationFor([
		{
			name: kind,
			subscriptions: scopes.map((name) => ({
				name,
				startFrom: "beginning",
				...(kind === "events" && { execution: { workload: "service-event" } }),
			})),
		},
	]);
	const manifest = new TopologyManifest(declaration),
		{ topic, subscriptions } = manifest.topics[0];
	const addr = new RedisAddresses(manifest.generation),
		stream = addr.stream(topic);
	await using cleanup = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "flume-redis-workload-failover-"));
	cleanup.defer(() => rm(root, { recursive: true, force: true }));
	const lab = await openLab();
	const open = async (url: string) => {
		const c = await connect(url);
		cleanup.defer(() => {
			if (c.isOpen) c.destroy();
		});
		return c;
	};
	const original = await open(lab.primary.address),
		promoted = await open(lab.replica.address);
	await barrier(original, promoted);
	const journal = DeploymentJournal.create(
		join(root, "journal"),
		"workload-failover",
	);
	const registration = await new RedisTopologyOperator(
		journal,
		original,
		manifest,
	).provision();
	await barrier(original, promoted);
	const verify = async (c: Client) => {
		const admin = new RedisTopologyAdmin(c, manifest, registration.authority);
		await admin.verifyRoutes(registration);
		for (const member of subscriptions)
			await admin.verifyEnrollment(member, "0-0");
	};
	await verify(promoted);
	const oldProfile = await profile(original),
		replicaProfile = await profile(promoted);
	const old = await runtime(original, lab.primary.address, manifest);
	const deploy = (url: URL) => ({
		system: "redis" as const,
		declaration,
		registration,
		runtimeUrl: url.href,
	});
	const producer = async (url: URL) => {
		const broker = openBroker(deploy(url), 4);
		cleanup.defer(() => broker.close());
		await broker.connect();
		const app = new Flume({
			broker,
			namespace: "ingress",
			clock: new SystemClock(),
			codec: new JsonCodec(),
			probe: new LoggingProbe({ error() {}, info() {}, warn() {} }),
		});
		return { app, broker };
	};
	const ingress = await producer(old);
	const ledger = new WorkloadLedger(scopes),
		fleet = new WorkloadFleet(ledger, root, kind);
	cleanup.defer(() => fleet.close());
	await fleet.start(deploy(old), seed);
	const workerReplicas = fleet.pids.length;
	assert.equal(workerReplicas, 4);
	using intents = new DatabaseSync(join(root, "intent.sqlite"));
	intents.exec(
		"PRAGMA synchronous=FULL; CREATE TABLE intent(id INTEGER PRIMARY KEY, payload BLOB NOT NULL, outcome TEXT) STRICT",
	);
	const insert = intents.prepare("INSERT INTO intent(id,payload) VALUES(?,?)"),
		complete = intents.prepare(
			"UPDATE intent SET outcome=? WHERE id=? AND outcome IS NULL",
		);
	const read = intents.prepare("SELECT payload,outcome FROM intent WHERE id=?");
	// The broker dies during this cut. The surviving controller persists the complete
	// bounded intent inventory before the clock starts, including a slot for the sentinel.
	const timedLimit = 3500;
	intents.exec("BEGIN");
	for (let id = 1; id <= timedLimit + 1; id++)
		insert.run(id, payload(id, inputs.at(id).bytes));
	intents.exec("COMMIT");
	const outcomes = new Map<number, Outcome>();
	const persistOutcomes = (first: number, last: number) => {
		intents.exec("BEGIN");
		for (let id = first; id <= last; id++) {
			const outcome = outcomes.get(id);
			assert.ok(outcome);
			assert.equal(complete.run(outcome, id).changes, 1);
		}
		intents.exec("COMMIT");
	};
	let offered = 0;
	const publish = async (app: Flume, timed?: CutIngress) => {
		const id = ++offered;
		const intent = read.get(id);
		assert.ok(intent?.payload instanceof Uint8Array && intent.outcome === null);
		const body = intent.payload;
		let outcome: Outcome = "confirmed";
		try {
			timed?.record();
			await app.emitEncoded(kind, body, { id: String(id) });
		} catch (error) {
			if (!(error instanceof PublishOutcomeError)) throw error;
			outcome = error.outcome;
		}
		outcomes.set(id, outcome);
		return id;
	};
	const calls: Promise<unknown>[] = [];
	const failure = new AbortController();
	const timed = new CutIngress(config.rate);
	const pumping = timed.pump(() => {
		assert.ok(
			offered < timedLimit,
			"failover ingress exceeded bounded inventory",
		);
		calls.push(
			publish(ingress.app, timed).catch((error) => failure.abort(error)),
		);
	}, failure);
	const assertHealthy = () => {
		failure.signal.throwIfAborted();
		fleet.assertHealthy();
	};
	const waitForIngress = async (observation: () => Promise<void>) => {
		await eventually(async () => {
			if (!failure.signal.aborted && !fleet.error) await observation();
		});
		assertHealthy();
	};
	// Keep ingress and the four subscribers active across the actual SIGKILL.
	let primaryAtTrigger: Awaited<ReturnType<typeof profile>>,
		partitionedReplica: Awaited<ReturnType<typeof profile>>;
	let trigger = 0,
		offersBeforeCut = 0,
		firstPostCutId = 0,
		processDeathDetectedMs = 0;
	try {
		await waitForIngress(async () => {
			for (const count of Object.values(fleet.durableReceiptCounts()))
				assert.ok(count > 0);
			assert.ok(outcomes.size >= 10);
		});
		// Stop new replication handshakes before killing the current link so bytes
		// buffered by the kernel cannot silently close the intended RPO gap.
		await promoted.configSet(
			"masteruser",
			"unprovisioned-replication-principal",
		);
		assert.equal(
			await original.sendCommand([
				"ACL",
				"GETUSER",
				"unprovisioned-replication-principal",
			]),
			null,
		);
		assert.equal(
			await original.sendCommand(["CLIENT", "KILL", "TYPE", "replica"]),
			1,
		);
		await waitForIngress(async () => {
			assert.equal((await profile(original)).replicas, 0);
			assert.equal((await profile(promoted)).masterLink, "down");
		});
		const frozenAt = offered;
		await waitForIngress(async () =>
			assert.ok(
				[...outcomes].some(
					([id, outcome]) => id > frozenAt && outcome === "confirmed",
				),
			),
		);
		[primaryAtTrigger, partitionedReplica] = await Promise.all([
			profile(original),
			profile(promoted),
		]);
		assert.equal(primaryAtTrigger.replicas, 0);
		assert.equal(partitionedReplica.masterLink, "down");
		assertHealthy();
		trigger = performance.now();
		offersBeforeCut = offered;
		fleet.beginRedisPrimaryLoss(trigger);
		await lab.compose("kill", "-s", "SIGKILL", "primary");
		assert.equal(
			await lab.docker(
				"inspect",
				"--format",
				"{{.State.ExitCode}}",
				lab.primary.id,
			),
			"137",
		);
		processDeathDetectedMs = performance.now() - trigger;
		firstPostCutId = offered + 1;
		await delay(200);
	} finally {
		timed.stop();
		await pumping;
		await bounded(Promise.all(calls), 15000, "predecessor publish outcomes");
		assertHealthy();
	}
	const offersWhileDown = offered - firstPostCutId + 1;
	const pacing = {
		...timed.report(ingress.broker.publishWindow.limits.maxCount),
		triggerOffsetMs: trigger - timed.started,
	};
	assert.ok(offersWhileDown > 0);
	assert.equal(outcomes.size, offered);
	persistOutcomes(1, offered);
	await fleet.close();
	const oldDisconnects = fleet.endRedisPrimaryLoss();
	await ingress.broker.close();
	// Promotion is an operator choice. The replica's snapshot is captured before any repair.
	assert.equal(await promoted.sendCommand(["REPLICAOF", "NO", "ONE"]), "OK");
	await promoted.configSet("masteruser", "");
	await verify(promoted);
	const promotedProfile = await profile(promoted);
	assert.equal(promotedProfile.role, "master");
	assert.equal(promotedProfile.runId, replicaProfile.runId);
	const survivor = await inventory(promoted, stream);
	await lab.compose("start", "primary");
	const reopened = await lab.reopenPrimary();
	const source = await eventually(() => open(reopened.address));
	const reopenedProfile = await profile(source);
	assert.notEqual(reopenedProfile.runId, oldProfile.runId);
	await verify(source);
	await denyOld(source, reopened.address, old);
	await denyOld(promoted, lab.replica.address, old);
	const sourceRows = await inventory(source, stream);
	assert.deepEqual(
		sourceRows.slice(0, survivor.length),
		survivor,
		"candidate is not an exact prefix of the old AOF",
	);
	const oldIds = new Set(sourceRows.map((r) => r.id)),
		survivedIds = new Set(survivor.map((r) => r.id));
	for (const row of sourceRows) {
		const intent = read.get(row.id);
		assert.ok(intent?.payload instanceof Uint8Array);
		assert.deepEqual(Buffer.from(intent.payload), row.payload);
		assert.ok(intent.outcome === "confirmed" || intent.outcome === "unknown");
	}
	assert.equal(oldIds.size, sourceRows.length);
	const preConfirmed = [...outcomes]
		.filter(([, result]) => result === "confirmed")
		.map(([id]) => id);
	assert.ok(preConfirmed.every((id) => oldIds.has(id)));
	const missingConfirmedOnPromotion = preConfirmed.filter(
		(id) => !survivedIds.has(id),
	).length;
	const unknownPresentOnPromotion = [...outcomes].filter(
		([id, result]) => result === "unknown" && survivedIds.has(id),
	).length;
	const missing = sourceRows.slice(survivor.length);
	assert.ok(
		missingConfirmedOnPromotion > 0,
		"replication cut failed to expose asynchronous primary-only admission",
	);
	// Keep this bounded AOF inventory before permitting the old volume to resynchronize.
	for (const row of missing)
		assert.equal(
			String(
				await promoted.sendCommand([
					"XADD",
					stream,
					row.position,
					"payload",
					row.frame,
				]),
			),
			row.position,
		);
	const repaired = await inventory(promoted, stream);
	assert.deepEqual(repaired, sourceRows);
	const recoveredFromOldAofIds = repaired
		.filter((row) => !survivedIds.has(row.id))
		.map((row) => row.id);
	await source.configSet("masterauth", new URL(reopened.address).password);
	assert.equal(
		await source.sendCommand(["REPLICAOF", "replica", "6379"]),
		"OK",
	);
	await barrier(promoted, source);
	await verify(promoted);
	await verify(source);
	assert.deepEqual(await inventory(source, stream), sourceRows);
	const fresh = await runtime(promoted, lab.replica.address, manifest);
	assert.notEqual(fresh.username, old.username);
	const recovery = await producer(fresh);
	const dependencyAvailableMs = Math.ceil(performance.now() - trigger);
	// The old processes have exited; restart against the same host receipt databases.
	await fleet.start(deploy(fresh), seed);
	const readersReadyMs = performance.now() - trigger;
	assert.equal(fleet.pids.length - workerReplicas, workerReplicas);
	const sentinel = await publish(recovery.app);
	persistOutcomes(sentinel, sentinel);
	assert.equal(outcomes.get(sentinel), "confirmed");
	const finalRows = await inventory(promoted, stream),
		last = finalRows.at(-1);
	assert.ok(last && last.id === sentinel && sentinel > firstPostCutId);
	assert.equal(finalRows.length, sourceRows.length + 1);
	assert.deepEqual(finalRows.slice(0, -1), sourceRows);
	const counts = { confirmed: 0, refused: 0, rejected: 0, unknown: 0 };
	for (const outcome of outcomes.values()) counts[outcome]++;
	const outcomesByOrdinal = intents
		.prepare(
			"SELECT id,outcome FROM intent WHERE outcome IS NOT NULL ORDER BY id",
		)
		.all()
		.map((row, index) => {
			assert.equal(row.id, index + 1);
			const outcome = outcomes.get(index + 1);
			assert.ok(outcome && outcome === row.outcome);
			return outcome;
		});
	assert.equal(outcomesByOrdinal.length, offered);
	const confirmedIds = new Set(
		[...outcomes].filter(([, o]) => o === "confirmed").map(([id]) => id),
	);
	const nativeIds = new Set(finalRows.map((r) => r.id));
	assert.equal(nativeIds.size, finalRows.length);
	const missingConfirmed = [...confirmedIds].filter(
		(id) => !nativeIds.has(id),
	).length;
	assert.equal(missingConfirmed, 0);
	const durableReceiptDigests: Record<string, string> = {};
	const firstConfirmedByScopeMs: Record<string, number> = {},
		effectsByScope: Record<string, number> = {},
		nativeSettledByScope: Record<string, number> = {};
	const hostObservation = new Map<string, number>();
	const sentinelsByScope: Record<
		string,
		{
			id: number;
			position: string;
			lastDelivered: string;
			hostCommittedMs: number;
			nativeObservedMs: number;
			elapsedMs: number;
		}
	> = {};
	let duplicateEffects = 0;
	while (Object.keys(effectsByScope).length < scopes.length) {
		if (fleet.error) throw fleet.error;
		assert.ok(
			performance.now() - trigger <= 300000,
			"recovery exceeded five minutes",
		);
		const groups = await promoted.xInfoGroups(stream);
		for (const member of subscriptions) {
			const scope = member.name;
			if (effectsByScope[scope] !== undefined) continue;
			const group = groups.find((g) => g.name === addr.group(member, ""));
			assert.ok(group);
			if (group["last-delivered-id"] !== last.position) continue;
			using db = new DatabaseSync(fleet.dbPath(scope), { readOnly: true });
			if (firstConfirmedByScopeMs[scope] === undefined) {
				const committed = db
					.prepare("SELECT id FROM completed WHERE id=?")
					.get(sentinel);
				if (committed && !hostObservation.has(scope))
					hostObservation.set(scope, Math.ceil(performance.now() - trigger));
				const hostCommittedMs = hostObservation.get(scope);
				if (
					hostCommittedMs === undefined ||
					!ledger.effects.get(scope)?.clientAck.has(last.position)
				)
					continue;
				const pending = await promoted.sendCommand([
					"XPENDING",
					stream,
					group.name,
					last.position,
					last.position,
					"1",
				]);
				if (!Array.isArray(pending) || pending.length !== 0) continue;
				const nativeObservedMs = Math.ceil(performance.now() - trigger);
				const elapsedMs = Math.max(hostCommittedMs, nativeObservedMs);
				assert.ok(elapsedMs <= 300000);
				firstConfirmedByScopeMs[scope] = elapsedMs;
				sentinelsByScope[scope] = {
					id: sentinel,
					position: last.position,
					lastDelivered: group["last-delivered-id"],
					hostCommittedMs,
					nativeObservedMs,
					elapsedMs,
				};
			}
			if (group.pending || group.lag !== 0) continue;
			const ids = db
				.prepare("SELECT id FROM completed ORDER BY id")
				.all()
				.map((r) => Number(r.id));
			const unique = new Set(ids);
			assert.deepEqual(unique, nativeIds);
			duplicateEffects += ids.length - unique.size;
			durableReceiptDigests[scope] = createHash("sha256")
				.update(JSON.stringify(ids))
				.digest("hex");
			effectsByScope[scope] = ids.filter((id) => confirmedIds.has(id)).length;
			nativeSettledByScope[scope] = finalRows.filter((row) =>
				confirmedIds.has(row.id),
			).length;
		}
		if (Object.keys(effectsByScope).length < scopes.length) await delay(25);
	}
	const fullyDrainedMs = Math.ceil(performance.now() - trigger);
	assert.equal(duplicateEffects, 0);
	for (const scope of scopes) {
		assert.equal(effectsByScope[scope], counts.confirmed);
		assert.equal(nativeSettledByScope[scope], counts.confirmed);
	}
	await barrier(promoted, source);
	await verify(source);
	assert.deepEqual(await inventory(source, stream), finalRows);
	for (const group of await source.xInfoGroups(stream)) {
		assert.equal(group["last-delivered-id"], last.position);
		assert.equal(group.pending, 0);
		assert.equal(group.lag, 0);
	}
	const [activePrimary, restoredReplica] = await Promise.all([
		profile(promoted),
		profile(source),
	]);
	await fleet.close();
	fleet.assertHealthy();
	console.log(
		JSON.stringify({
			type: "workload-failover",
			adapter: "redis",
			generation: registration.generation,
			kind,
			repetition,
			node: process.versions.node,
			seed,
			offered,
			offeredRate: config.rate,
			pacing,
			recoveryClock: {
				processDeathDetectedMs,
				dependencyAvailableMs,
				fullyDrainedMs,
				reader: oldDisconnects.length
					? {
							status: "disconnect-observed",
							observedMs: Math.min(...oldDisconnects.map((r) => r.observedMs)),
						}
					: { status: "ready-observed", observedMs: readersReadyMs },
			},
			...counts,
			missingConfirmed,
			workerReplicas,
			sourcePositions: finalRows.map((r) => [r.position, r.id]),
			outcomesByOrdinal,
			durableReceiptDigests,
			duplicateEffects,
			physicalRecords: finalRows.length,
			nativeLogicalIds: nativeIds.size,
			effectsByScope,
			nativeSettledByScope,
			firstConfirmedByScopeMs,
			sentinelsByScope,
			replicas: 2,
			brokerVersion: oldProfile.version,
			environment: environment(),
			cut: {
				offersBeforeCut,
				offersWhileDown,
				exitCode: 137,
				originalPrimary: oldProfile,
				primaryAtTrigger,
				partitionedReplica,
				firstPostCutId,
				postRepairSentinelId: sentinel,
				promotedCandidate: replicaProfile,
				atPromotion: promotedProfile,
				oldAof: reopenedProfile,
				primaryVolume: reopened.volume,
				promotedVolume: lab.replica.volume,
				oldFleetDisconnects: oldDisconnects,
				oldPrincipalDeniedOnBoth: true,
				restoredReplicaOnline: true,
				freshPrincipal: true,
				activePrimary,
				restoredReplica,
				generation: registration.generation,
				authority: registration.authority,
				revision: registration.revision,
			},
			rpo: {
				primaryOnlyIds: missing.map((r) => r.id),
				recoveredFromOldAofIds,
				missingConfirmedOnPromotion,
				unknownPresentOnPromotion,
				oldAofRecords: sourceRows.length,
				promotedRecordsBeforeRepair: survivor.length,
				replicaFrontier: survivor.at(-1)?.position ?? "0-0",
				oldAofFrontier: sourceRows.at(-1)?.position ?? "0-0",
			},
		}),
	);
}
void run().catch((e) => {
	console.error(e);
	process.exitCode = 1;
});
