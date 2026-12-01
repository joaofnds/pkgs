import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DeploymentJournal,
	type GenerationChange,
	GenerationCutover,
} from "@joaofnds/flume/operator";
import { RedisAddresses } from "@joaofnds/flume-redis";
import { RedisTopologyOperator } from "@joaofnds/flume-redis/operator";
import { reportFailure } from "./failure-report";
import { replayRecord } from "./generation-replay-coverage";
import { eventually, LocalBrokerLab } from "./local-broker-lab";
import {
	compose,
	type Endpoint,
	Endpoints,
	endpoints,
	generationReclaim,
	manifestFor,
	type Position,
	pendingIds,
	physical,
	RedisGenerationDomain,
	storedJobs,
} from "./redis-generation-domain";
import { HostEffects } from "./redis-generation-effects";
import { exerciseRetirement } from "./redis-generation-retirement";
import { activationKey } from "./redis-generation-witness";
import {
	heldWorker,
	recoverSuccessor,
	returningWorkerRefused,
} from "./redis-generation-worker";
import { jobFrame } from "./redis-job-frame";

const deployment = "redis-generation";
const cutoverPath = (root: string) => join(root, "operator");
const effectsPath = (root: string) => join(root, "effects.sqlite");

interface ChildFixture {
	project: string;
	endpoint: string;
	infra: Endpoints["infra"];
	identities: Endpoints["identities"];
	positions: { blue: Position; green: Position };
	volumes: Record<Endpoint, string>;
	change: GenerationChange;
}

async function interruptedOperator(root: string, at: string) {
	assert.ok(at === "withdrawal" || at === "admission");
	const fixture: ChildFixture = JSON.parse(
		await readFile(join(root, "private.json"), "utf8"),
	);
	const local = await LocalBrokerLab.local();
	assert.equal(local.endpoint, fixture.endpoint);
	assert.match(fixture.project, /^flume-lab-[a-f0-9-]+$/);
	const servers = new Endpoints(
		local,
		fixture.project,
		fixture.infra,
		fixture.identities,
	);
	await servers.discover();
	const effects = new HostEffects(effectsPath(root));
	try {
		const domain = new RedisGenerationDomain(
			servers,
			effects,
			fixture.positions,
			fixture.volumes,
		);
		const interrupt = (): never => process.exit(72);
		if (at === "withdrawal") domain.interruptWithdrawal = interrupt;
		else domain.interruptAdmission = interrupt;
		await new GenerationCutover(
			DeploymentJournal.open(cutoverPath(root), deployment),
			domain,
		).activate(fixture.change);
		throw new Error("operator passed interruption boundary");
	} finally {
		effects.close();
	}
}

async function interrupt(root: string, at: string) {
	const child = spawn(
		process.execPath,
		[
			join(process.cwd(), "qualification", "redis-generation-cutover.ts"),
			"--interrupt",
			root,
			at,
		],
		{ stdio: ["ignore", "inherit", "inherit"], timeout: 60_000 },
	);
	const [code] = await once(child, "exit");
	assert.equal(code, 72);
}

async function verifyPendingPages(servers: Endpoints) {
	const stream = "fixture:pending-inventory";
	const group = "pagination";
	return servers.run("primary", async (c) => {
		await c.xGroupCreate(stream, group, "0-0", { MKSTREAM: true });
		try {
			const ids = Array.from({ length: 17 }, (_, i) => `${i + 1}-0`);
			for (const id of ids) await c.xAdd(stream, id, { job: id });
			await c.xReadGroup(
				group,
				"reader",
				{ key: stream, id: ">" },
				{ COUNT: ids.length },
			);
			const summary = await c.xPending(stream, group);
			assert.deepEqual(
				await pendingIds(c, stream, group, summary.pending),
				ids,
			);
			await assert.rejects(
				pendingIds(c, stream, group, 257),
				/coverage unknown/,
			);
			return summary.pending;
		} finally {
			await c.del(stream);
		}
	});
}

async function run() {
	const lab = await LocalBrokerLab.local();
	const root = await mkdtemp(join(tmpdir(), "flume-redis-generation-"));
	console.log("Disposable Redis generation project", lab.project, root);
	const cleanup = new AsyncDisposableStack();
	cleanup.defer(() => rm(root, { recursive: true, force: true }));
	cleanup.defer(() =>
		compose(lab, lab.project, "down", "--volumes", "--timeout", "2").then(
			() => {},
		),
	);
	try {
		await compose(
			lab,
			lab.project,
			"up",
			"-d",
			"--wait",
			"--wait-timeout",
			"30",
		);
		const servers = new Endpoints(lab);
		await servers.discover();
		await servers.replication();
		const pagedPending = await verifyPendingPages(servers);
		const manifests = {
			blue: manifestFor("blue"),
			green: manifestFor("green"),
		};
		const journal = DeploymentJournal.create(cutoverPath(root), deployment);
		const provision = async (g: "blue" | "green") =>
			servers.run("primary", async (client) => {
				const admin = new RedisTopologyOperator(
					journal,
					client,
					manifests[g],
					generationReclaim,
				);
				const registration = await admin.provisionRoutes(),
					frontier = await admin.enroll(
						manifests[g].topics[0].subscriptions[0],
					);
				return physical(manifests[g], registration, frontier);
			});
		const positions = {
			blue: await provision("blue"),
			green: await provision("green"),
		};
		const effects = new HostEffects(effectsPath(root));
		cleanup.defer(() => effects.close());
		const volumes = {
			primary: await servers.volumeId("primary"),
			replica: await servers.volumeId("replica"),
		};
		const domain = new RedisGenerationDomain(
			servers,
			effects,
			positions,
			volumes,
		);
		const activate = (change: GenerationChange) =>
			new GenerationCutover(
				DeploymentJournal.open(cutoverPath(root), deployment),
				domain,
			).activate(change);
		await domain.witness.initialize(journal.status().authority);
		const bootstrap = {
			from: null,
			to: "blue",
			expectedRevision: journal.status().revision,
		};
		const stateFile = join(cutoverPath(root), "state.sqlite");
		const beforeBlue = join(root, "before-blue.sqlite"),
			blueOnly = join(root, "blue-current.sqlite"),
			greenCurrent = join(root, "green-current.sqlite");
		await copyFile(stateFile, beforeBlue);
		const routeMarker = new RedisAddresses("green").routeKey(
			positions.green.stream,
		);
		const savedMarker = await servers.run("primary", (c) => c.get(routeMarker));
		assert.equal(savedMarker, positions.green.receipt.revision);
		await servers.run("primary", async (c) => {
			await c.set(routeMarker, "foreign-registration");
			assert.deepEqual(
				await c.sendCommand(["WAITAOF", "1", "1", "5000"]),
				[1, 1],
			);
		});
		await assert.rejects(activate(bootstrap), { reason: "refused" });
		assert.equal(
			(await domain.witness.observe(journal.status().authority)).pending,
			null,
		);
		await servers.run("primary", async (c) => {
			assert.ok(savedMarker);
			await c.set(routeMarker, savedMarker);
			assert.deepEqual(
				await c.sendCommand(["WAITAOF", "1", "1", "5000"]),
				[1, 1],
			);
		});
		await activate(bootstrap);
		await copyFile(stateFile, blueOnly);
		const blueIntent = JSON.parse(
			journal.receipt("generation.activate", "blue") ??
				assert.fail("bootstrap receipt missing"),
		).intent;
		const fresh = DeploymentJournal.create(
			join(root, "fresh-root"),
			deployment,
		);
		await assert.rejects(
			new GenerationCutover(fresh, domain).activate({
				from: null,
				to: "green",
				expectedRevision: fresh.status().revision,
			}),
			/authority differs/,
		);
		for (const principal of Object.values(servers.identities.blue)) {
			await assert.rejects(
				servers.run(
					"primary",
					(c) => c.set(activationKey, "untrusted"),
					principal,
				),
				/NOPERM/,
			);
		}
		const change = {
			from: "blue",
			to: "green",
			expectedRevision: journal.status().revision,
		};
		await writeFile(
			join(root, "private.json"),
			JSON.stringify({
				project: lab.project,
				endpoint: lab.endpoint,
				infra: servers.infra,
				identities: servers.identities,
				positions,
				volumes,
				change,
			} satisfies ChildFixture),
			{ mode: 0o600 },
		);
		const old = positions.blue,
			next = positions.green;
		assert.notEqual(old.stream, next.stream);
		assert.notEqual(old.group, next.group);
		const oldRuntime = await servers.open(
			"primary",
			servers.identities.blue.runtime,
		);
		const oldAdmin = await servers.open(
			"primary",
			servers.identities.blue.admin,
		);
		const lateReader = await servers.open(
			"primary",
			servers.identities.blue.runtime,
		);
		await oldAdmin.xGroupCreateConsumer(
			old.stream,
			old.group,
			"empty-consumer",
		);
		await exerciseRetirement(
			servers,
			journal,
			new GenerationCutover(journal, domain),
			manifests.blue,
			old,
			next,
		);
		for (const client of [oldRuntime, oldAdmin, lateReader])
			cleanup.defer(() => {
				if (client.isOpen) client.destroy();
			});
		for (const [pos, job] of [
			["1-0", "completed"],
			["2-0", "pending"],
			["3-0", "unread"],
		] as const) {
			const payload = jobFrame(job);
			effects.issue(old.scope, pos, job, payload);
			assert.equal(await oldRuntime.xAdd(old.stream, pos, { payload }), pos);
		}
		const first = await oldRuntime.xReadGroup(
			old.group,
			"old-reader",
			{ key: old.stream, id: ">" },
			{ COUNT: 1 },
		);
		assert.deepEqual(
			first?.[0].messages.map((row) => row.id),
			["1-0"],
		);
		assert.ok(first);
		const firstNative = await servers.run("primary", (c) =>
			storedJobs(c, old.stream),
		);
		effects.commit(
			old.scope,
			"1-0",
			firstNative[0][1].job,
			firstNative[0][1].body,
		);
		assert.equal(await oldRuntime.xAck(old.stream, old.group, "1-0"), 1);
		const predecessor = heldWorker(
			servers,
			manifests.blue,
			old,
			"blue",
			"old-reader",
			"pending",
		);
		cleanup.defer(() => predecessor.close());
		await predecessor.start();
		const replayBody = jobFrame("completed");
		const replays = ["1-0", "1-1"].map((id, i) =>
			replayRecord(
				old.replay,
				old.group,
				id,
				String(i + 1).repeat(64),
				replayBody,
			),
		);
		await servers.run("primary", async (c) => {
			for (const replay of replays)
				assert.equal(
					await c.xAdd(old.replay, replay.position, {
						payload: replayBody,
						replayId: replay.replayId,
					}),
					replay.position,
				);
			for (const row of replays) effects.replayReceipts.accepted(row);
			const pending = await c.xReadGroup(
				old.group,
				"cutover-replay-reader",
				{ key: old.replay, id: ">" },
				{ COUNT: 1 },
			);
			assert.equal(pending?.[0].messages[0].id, replays[0].position);
		});

		await eventually(async () =>
			assert.equal(await servers.run("replica", (c) => c.xLen(old.stream)), 3),
		);
		assert.equal(await oldAdmin.sendCommand(["MULTI"]), "OK");
		assert.equal(
			await oldAdmin.sendCommand([
				"XADD",
				old.stream,
				"4-0",
				"job",
				"buffered",
			]),
			"QUEUED",
		);
		assert.equal(await oldRuntime.sendCommand(["MULTI"]), "OK");
		assert.equal(
			await oldRuntime.sendCommand(["XACK", old.stream, old.group, "2-0"]),
			"QUEUED",
		);

		assert.equal(await lateReader.sendCommand(["MULTI"]), "OK");
		assert.equal(
			await lateReader.sendCommand([
				"XREADGROUP",
				"GROUP",
				old.group,
				"empty-consumer",
				"STREAMS",
				old.stream,
				">",
			]),
			"QUEUED",
		);
		const successorClosed = async () => {
			for (const node of endpoints)
				for (const cred of Object.values(servers.identities.green))
					await servers.denied(node, cred);
		};
		const fenceRequested = performance.now();
		await interrupt(root, "withdrawal");
		await servers.discover();
		await servers.replication();
		for (const cred of Object.values(servers.identities.blue)) {
			await servers.denied("primary", cred);
			assert.equal(await servers.run("replica", (c) => c.ping(), cred), "PONG");
		}
		await successorClosed();
		await assert.rejects(activate(change), /generation coverage gap/);
		const savedChange = journal.status().pending;
		assert.ok(savedChange);
		const reservedChange = JSON.parse(savedChange.intent);
		assert.equal(
			await domain.reserve(reservedChange, "interrupted-controller"),
			"reserved",
		);
		assert.equal(
			await domain.reserve(reservedChange, "recovery-controller"),
			"reserved",
		);
		await assert.rejects(
			domain.commit(reservedChange, "interrupted-controller"),
			/native activation reservation differs/,
		);
		await successorClosed();
		const gap =
			domain.observation?.predecessor ?? assert.fail("coverage report missing");
		assert.deepEqual(gap, {
			status: "gap",
			covered: ["1-0"],
			gap: ["2-0", "3-0"],
			unknown: [],
			pending: ["2-0"],
			unread: ["3-0"],
		});
		await successorClosed();

		await servers.enable("replica", "blue", "admin", old);
		assert.equal(
			await servers.run(
				"replica",
				(c) => c.ping(),
				servers.identities.blue.admin,
			),
			"PONG",
		);
		await assert.rejects(
			activate(change),
			/credential must be denied on replica/,
		);
		await successorClosed();
		await servers.denied("replica", servers.identities.blue.admin);
		await servers.enable("replica", "blue", "admin", old);
		await servers.run("replica", (c) =>
			c.sendCommand(["ACL", "DELUSER", servers.identities.blue.admin.username]),
		);
		await servers.denied("replica", servers.identities.blue.admin);
		await assert.rejects(
			activate(change),
			/retired credential persists on replica/,
		);
		await successorClosed();
		await compose(lab, lab.project, "restart", "-t", "1", "primary", "replica");
		await servers.discover();
		await servers.replication();
		await assert.rejects(activate(change), /generation coverage gap/);
		await successorClosed();
		const retained = await servers.run("primary", (c) =>
			storedJobs(c, old.stream),
		);
		for (const [pos, row] of retained.slice(1))
			effects.commit(old.scope, pos, row.job, row.body);
		for (const [offset, replay] of replays.entries()) {
			await assert.rejects(activate(change), /generation coverage gap/);
			await successorClosed();
			assert.deepEqual(domain.observation?.replay.predecessor, {
				records: replays,
				pending: 1,
				unread: 1,
			});
			assert.deepEqual(
				domain.observation?.replay.uncovered,
				replays.slice(offset),
			);
			assert.ok(
				effects.hasReplayEffect(old.scope, replay),
				"original effect must already be committed",
			);
			effects.replayReceipts.account(replay);
		}
		await servers.run("primary", async (c) => {
			const rest = await c.xReadGroup(
				old.group,
				"cutover-replay-reader",
				{ key: old.replay, id: ">" },
				{ COUNT: 1 },
			);
			assert.equal(rest?.[0].messages[0].id, replays[1].position);
			assert.equal(
				await c.xAck(
					old.replay,
					old.group,
					replays.map((row) => row.position),
				),
				2,
			);
		});
		await servers.replication();
		await interrupt(root, "admission");
		const partial = await servers.open(
			"primary",
			servers.identities.green.runtime,
		);
		cleanup.defer(() => {
			if (partial.isOpen) partial.destroy();
		});
		await servers.denied("replica", servers.identities.green.runtime);
		const alternate = effects.copyTo(
			join(root, "alternate-publish-intent.sqlite"),
		);
		cleanup.defer(() => alternate.close());
		alternate.issue(
			next.scope,
			"2-0",
			"successor",
			jobFrame("different bytes", "successor"),
		);
		const alternateId = effects.copyTo(join(root, "alternate-event-id.sqlite"));
		cleanup.defer(() => alternateId.close());
		alternateId.issue(
			next.scope,
			"2-0",
			"successor",
			jobFrame("successor", "different-id"),
		);
		const intended = jobFrame("successor");
		effects.issue(next.scope, "2-0", "successor", intended);
		assert.equal(
			await partial.xAdd(next.stream, "2-0", {
				payload: intended,
			}),
			"2-0",
		);
		const successor = heldWorker(
			servers,
			manifests.green,
			next,
			"green",
			"partial-reader",
			"successor",
		);
		cleanup.defer(() => successor.close());
		await successor.start();
		assert.ok(predecessor.inside && successor.inside);
		const staleAck = await predecessor.finishFenced();
		assert.ok(successor.inside);
		assert.deepEqual(
			(await partial.xPendingRange(next.stream, next.group, "-", "+", 1)).map(
				(row) => [row.id, row.consumer],
			),
			[["2-0", "partial-reader"]],
		);
		await returningWorkerRefused(servers, manifests.blue, old);
		assert.equal(await partial.sendCommand(["MULTI"]), "OK");
		assert.equal(
			await partial.sendCommand(["XACK", next.stream, next.group, "2-0"]),
			"QUEUED",
		);
		effects.expire(old.scope, "1-0");
		await assert.rejects(activate(change), /generation coverage unknown/);
		const unknown =
			domain.observation?.predecessor ?? assert.fail("coverage missing");
		assert.deepEqual(unknown.unknown, ["1-0"]);
		assert.deepEqual(
			domain.observation?.replay.uncovered,
			replays,
			"expired host receipt cannot cover either replay",
		);
		for (const node of endpoints)
			for (const id of [
				...Object.values(servers.identities.blue),
				...Object.values(servers.identities.green),
			])
				await servers.denied(node, id);
		await assert.rejects(
			partial.sendCommand(["EXEC"]),
			/closed|offline|socket/i,
		);
		const partialAck = await successor.finishFenced();
		effects.refresh(old.scope, "1-0");
		const compareHost = async (host: HostEffects) => {
			const comparison = new RedisGenerationDomain(
				servers,
				host,
				positions,
				volumes,
			);
			await assert.rejects(
				new GenerationCutover(
					DeploymentJournal.open(cutoverPath(root), deployment),
					comparison,
				).activate(change),
				/generation coverage unknown/,
			);
			assert.deepEqual(comparison.observation?.successor.unknown, ["2-0"]);
			await successorClosed();
		};
		await compareHost(alternate);
		await compareHost(alternateId);
		await assert.rejects(activate(change), /generation coverage gap/);
		assert.deepEqual(domain.observation?.successor.gap, ["2-0"]);
		assert.deepEqual(domain.observation?.successor.pending, ["2-0"]);
		await successorClosed();
		const [[position, stored]] = await servers.run("primary", (c) =>
			storedJobs(c, next.stream),
		);
		assert.equal(position, "2-0");
		effects.commit(next.scope, "2-0", stored.job, stored.body);
		const missingEffect = effects.copyTo(
			join(root, "restored-receipt-only.sqlite"),
		);
		cleanup.defer(() => missingEffect.close());
		missingEffect.loseEffect(next.scope, "successor");
		await compareHost(missingEffect);
		const successorReplay = replayRecord(
			next.replay,
			next.group,
			"2-0",
			replays[0].replayId,
			intended,
		);
		await servers.run("primary", (c) =>
			c.xAdd(next.replay, successorReplay.position, {
				payload: intended,
				replayId: successorReplay.replayId,
			}),
		);
		effects.replayReceipts.accepted(successorReplay);
		await servers.replication();
		await assert.rejects(activate(change), /generation coverage gap/);
		await successorClosed();
		assert.deepEqual(domain.observation?.replay.successor, {
			records: [successorReplay],
			pending: 0,
			unread: 1,
		});
		assert.deepEqual(domain.observation?.replay.uncovered, [successorReplay]);
		assert.ok(effects.hasReplayEffect(next.scope, successorReplay));
		effects.replayReceipts.account(successorReplay);
		await servers.run("primary", async (c) => {
			const raw = await c.xReadGroup(
				next.group,
				"successor-replay-proof",
				{ key: next.replay, id: ">" },
				{ COUNT: 1 },
			);
			assert.equal(raw?.[0].messages[0].id, successorReplay.position);
			assert.equal(
				await c.xAck(next.replay, next.group, successorReplay.position),
				1,
			);
		});
		await servers.replication();
		const admitted = await activate(change);
		assert.equal(admitted.generation, "green");
		const complete = effects.read(admitted.report);
		assert.deepEqual(complete.predecessor?.covered, ["1-0", "2-0", "3-0"]);
		assert.deepEqual(complete.successor.covered, ["2-0"]);
		const committedWitness = await domain.witness.observe(
			journal.status().authority,
		);
		await copyFile(stateFile, greenCurrent);
		try {
			await copyFile(beforeBlue, stateFile);
			await assert.rejects(activate(bootstrap), /native predecessor differs/);
			await copyFile(blueOnly, stateFile);
			const restored = DeploymentJournal.open(cutoverPath(root), deployment);
			assert.equal(restored.status().authority, committedWitness.authority);
			assert.equal(restored.latestTarget("generation.activate"), "blue");
			await assert.rejects(
				activate(bootstrap),
				/native active generation differs|native predecessor differs/,
			);
		} finally {
			await copyFile(greenCurrent, stateFile);
		}
		await assert.rejects(
			domain.commit(blueIntent, "stale-attempt"),
			/native activation reservation differs/,
		);
		await assert.rejects(
			domain.verifyActive(blueIntent),
			/native active generation differs/,
		);
		assert.deepEqual(
			await domain.witness.observe(journal.status().authority),
			committedWitness,
		);
		for (const node of endpoints)
			for (const cred of Object.values(servers.identities.blue))
				await servers.denied(node, cred);
		for (const stale of [oldAdmin, oldRuntime])
			await assert.rejects(
				stale.sendCommand(["EXEC"]),
				/closed|offline|socket/i,
			);
		const inspect = () =>
			servers.run("primary", async (c) => ({
				oldStored: await c.xLen(old.stream),
				oldPending: (await c.xPending(old.stream, old.group)).pending,
				newPending: (await c.xPending(next.stream, next.group)).pending,
				newStored: await c.xLen(next.stream),
			}));
		assert.deepEqual(await inspect(), {
			oldStored: 3,
			oldPending: 1,
			newPending: 1,
			newStored: 1,
		});
		assert.equal(
			await servers.run(
				"primary",
				async (c) => (await c.xPending(next.stream, next.group)).pending,
			),
			1,
		);
		await compose(lab, lab.project, "restart", "-t", "1", "primary", "replica");
		await servers.discover();
		await servers.replication();
		const managedDeliveryCount = await recoverSuccessor(
			servers,
			manifests.green,
			next,
			effects,
		);
		const cutThroughSettlementMs = Math.ceil(
			performance.now() - fenceRequested,
		);
		assert.ok(
			cutThroughSettlementMs <= 300_000,
			"local operator failover exceeded five minutes",
		);
		const retirement = await exerciseRetirement(
			servers,
			journal,
			new GenerationCutover(journal, domain),
			manifests.blue,
			old,
			next,
			lateReader,
		);
		for (const node of endpoints) {
			for (const cred of Object.values(servers.identities.blue))
				await servers.denied(node, cred);
			for (const cred of Object.values(servers.identities.green))
				assert.equal(await servers.run(node, (c) => c.ping(), cred), "PONG");
		}
		assert.deepEqual(await inspect(), {
			oldStored: 3,
			oldPending: 1,
			newPending: 0,
			newStored: 1,
		});
		console.log(
			JSON.stringify({
				project: lab.project,
				endpoints,
				operatorExits: 2,
				replayAtCut: {
					predecessor: replays.map((r) => [r.stream, r.consumer, r.position]),
					successor: successorReplay,
					pending: 1,
					unread: 1,
				},
				pagedPending,
				reopenedOldCredentialRefused: true,
				persistedOnlyOldCredentialRefused: true,
				gap,
				expired: unknown.status,
				covered: complete.predecessor?.covered,
				retainedSuccessor: complete.successor.covered,
				freshAndRestoredRootsRefused: 3,
				foreignRouteRefused: true,
				witnessCredentialWriteRefusals: 2,
				partialSuccessorCommandContained: true,
				offlineFenceSurvivedAdditionalRestart: true,
				bufferedCommandsDiscarded: 2,
				sameBrokerPosition: "2-0",
				newPendingAfterOldExec: 1,
				newConfirmedSettlement: 1,
				managedSuccessorRedelivery: managedDeliveryCount,
				concurrentManagedHandlers: ["blue", "green"],
				staleAck,
				partialAck,
				returningPredecessorRefused: true,
				sameIdWrongBodyRefused: true,
				sameBodyWrongIdRefused: true,
				restoredReceiptMissingEffectRefused: true,
				cutThroughSettlementMs,
				lossObjective:
					"same-disk restart: zero confirmed loss; asynchronous promotion: reconcile against outbox",
				retirement,
				verifiedAfterRestart: true,
			}),
		);
	} finally {
		await cleanup.disposeAsync();
	}
}

(process.argv[2] === "--interrupt"
	? interruptedOperator(process.argv[3], process.argv[4])
	: run()
).catch(reportFailure);
