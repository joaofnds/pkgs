import assert from "node:assert/strict";
import { mkdtemp, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	Flume,
	JsonCodec,
	LoggingProbe,
	PublishOutcomeError,
	SystemClock,
} from "@joaofnds/flume";
import { type ResolvedOptions, resolveOptions } from "@joaofnds/flume-redis";
import {
	natsAdmin,
	natsRuntime,
	redisAdminUrl,
	redisUrl,
} from "../benchmark/bench-endpoints";
import {
	declarationFor,
	openBroker,
	provisionNats,
	provisionRedis,
	redisBrokerOptions,
} from "../benchmark/bench-topology";
import { reportFailure } from "./failure-report";
import { recordObservation } from "./observations";
import { holdInDeadConsumer } from "./redis-dead-consumer";
import { environment, natsStorage, redisStorage } from "./workload-environment";
import { bounded, WorkloadFleet } from "./workload-fleet";
import { Inputs, type Kind, payload, workloads } from "./workload-inputs";
import { offerPacing, WorkloadLedger } from "./workload-ledger";
import { OfferThreadMeter } from "./workload-offer-thread";
import { openOracle } from "./workload-oracle";
import { waitUntil } from "./workload-pacing";
import { ResourceSampler } from "./workload-resource-sampler";

type Case = "steady" | "burst" | "backlog" | "reclaim" | "smoke";
const deadConsumerOfferMs = 6000;
// The bundle step writes this worker beside the driver, so the harness hash covers it.
const resourceWorker = "workload-resource-worker.js";
type PendingSet = Awaited<ReturnType<typeof holdInDeadConsumer>> & {
	worker: Pick<ResolvedOptions, "readCount" | "readTimeout" | "reclaim">;
};
const seed = Number(process.env.FLUME_WORKLOAD_SEED ?? 370067);
assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff);
const profile = process.env.FLUME_WORKLOAD_PROFILE ?? "single-node-test";
assert.ok(profile === "single-node-test" || profile === "replicated");
const replicated = profile === "replicated";
const interrupted = new AbortController();
process.once("SIGTERM", () =>
	interrupted.abort(new Error("qualification interrupted")),
);
process.once("SIGINT", () =>
	interrupted.abort(new Error("qualification interrupted")),
);
async function run(backend: "redis" | "nats", kind: Kind, scenario: Case) {
	assert.ok(
		scenario === "smoke" || replicated,
		"reference measurements require replicated fixture",
	);
	const config = workloads[kind];
	const workersUnavailable = scenario === "backlog" || scenario === "reclaim";
	const maxDrainMs = scenario === "backlog" ? config.backlogMs * 2 : 300000;
	const inputs = new Inputs(kind, seed);
	await using cleanup = new AsyncDisposableStack();
	const dir = await mkdtemp(join(tmpdir(), "flume-workload-"));
	cleanup.defer(() => rm(dir, { recursive: true, force: true }));
	const fs = await statfs(dir);
	assert.ok(
		fs.bavail * fs.bsize > 4 * 1024 ** 3,
		"need 4GiB free for capped workload",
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
	const fixture =
		backend === "redis"
			? await provisionRedis(declaration, redisUrl, redisAdminUrl)
			: await provisionNats(
					declaration,
					natsRuntime,
					natsAdmin,
					768 * 1024 ** 2,
					256 * 1024 ** 2,
				);
	cleanup.defer(() => fixture.close());
	const oracle = await openOracle(fixture.deployment, replicated);
	cleanup.defer(() => oracle.close());
	const sampler = new ResourceSampler(
		join(dirname(process.argv[1]), resourceWorker),
		{ backend, replicated },
		30000,
	);
	cleanup.defer(() => sampler.close());
	const producer = openBroker(fixture.deployment, 4);
	cleanup.defer(() => producer.close());
	await producer.connect();
	const app = new Flume({
		namespace: "ingress",
		broker: producer,
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe: new LoggingProbe({ info() {}, warn() {}, error() {} }),
	});
	// A burst offers fastest, so its lag limit of eight intervals is the tightest of any phase. Its replicas yield to the offer loop on a busy host.
	const replicaNiceAboveRunner = scenario === "burst" ? 10 : 0;
	const ledger = new WorkloadLedger(config.effects),
		fleet = new WorkloadFleet(ledger, dir, kind, replicaNiceAboveRunner);
	cleanup.defer(() => fleet.close());
	if (!workersUnavailable) await fleet.start(fixture.deployment, seed);
	const phases =
		scenario === "steady"
			? ([
					["warmup", 15000, config.rate],
					...Array.from(
						{ length: 3 },
						(_, i) => [`steady-${i + 1}`, 60000, config.rate] as const,
					),
				] as const)
			: scenario === "backlog"
				? ([["workers-unavailable", config.backlogMs, config.rate]] as const)
				: scenario === "reclaim"
					? ([["dead-consumer", deadConsumerOfferMs, config.rate]] as const)
					: scenario === "burst"
						? ([["burst", config.burstMs, config.burstRate]] as const)
						: ([["smoke", 2000, config.rate]] as const);
	const reference = environment(["workload-replica.js", resourceWorker]);
	const initial = await oracle.sample();
	assert.ok(
		initial.records === 0 && initial.parked === 0 && initial.replay === 0,
	);
	recordObservation({
		type: "start",
		backend,
		kind,
		scenario,
		profile,
		seed,
		declaration: fixture.deployment.declaration,
		artifact: reference,
		broker: oracle.profile,
		storage: replicated
			? await (backend === "redis" ? redisStorage() : natsStorage())
			: undefined,
		workload: config,
		initialNative: {
			records: initial.records,
			parked: initial.parked,
			replay: initial.replay,
			resources: initial.resources,
		},
		initialResources: await sampler.measure(fleet.pids),
		limits: producer.publishWindow.limits,
		workerLimits: {
			replicas: 4,
			slotsPerReplica: 4,
			waitersPerReplica: 1,
			maxBytesPerSlot: backend === "redis" ? 65536 : 65536 + 512,
			niceAboveRunner: replicaNiceAboveRunner,
		},
		pacingPolicy: { producerWindowFraction: 1 / 8, maxEarlyIntervals: 1 },
		phases,
		cap: {
			maxOffers: 90000,
			observationPage: 128,
			nativeReadConcurrency: 8,
			processes: 5,
			maxDrainMs,
		},
	});
	let phaseError: unknown,
		polling: Promise<void> | undefined,
		nextPoll = 0;
	let pressureDisabled = false;
	const observe = (s: Awaited<ReturnType<typeof oracle.sample>>) => {
		ledger.observe(s, performance.now());
		if (!pressureDisabled && s.resources.maxObservedMemoryRatio >= 0.75) {
			pressureDisabled = true;
			recordObservation({
				type: "pressure",
				backend,
				kind,
				scenario,
				disabledIngress: true,
				threshold: 0.75,
				resources: s.resources,
			});
		}
	};
	observe(initial);
	const sample = () =>
		bounded(oracle.sample(), 10000, "native oracle deadline").then(observe);
	const resourceCadenceMs = 15000;
	let resourcePoll: Promise<void> | undefined,
		nextResource = performance.now() + resourceCadenceMs;
	const measureResources = async () => {
		nextResource = performance.now() + resourceCadenceMs;
		const result = await sampler.measure(fleet.pids);
		ledger.peak("sampledTcpConnections", result.harnessAndWorkerTcp);
		for (const [node, usage] of Object.entries(result.nodes)) {
			ledger.peak(`${node}DiskBytes`, usage.diskBytes);
			ledger.peak(`${node}RssBytes`, usage.rssBytes);
		}
		return result;
	};
	const pollResources = () => {
		if (!resourcePoll && performance.now() >= nextResource) {
			resourcePoll = measureResources()
				.then(
					() => {},
					(cause) => {
						phaseError = cause;
					},
				)
				.finally(() => {
					resourcePoll = undefined;
				});
		}
	};
	const poll = () => {
		pollResources();
		if (!polling && performance.now() >= nextPoll) {
			nextPoll = performance.now() + 100;
			polling = sample()
				.catch((cause) => {
					phaseError = cause;
				})
				.finally(() => {
					polling = undefined;
				});
		}
	};
	const healthy = () => {
		interrupted.signal.throwIfAborted();
		if (phaseError) throw phaseError;
		if (fleet.error) throw fleet.error;
	};
	const pending = new Set<Promise<void>>();
	const windows = [];
	try {
		for (const [phase, duration, rate] of phases) {
			await sample();
			assert.ok(
				ledger.drained() && ledger.parked === 0 && ledger.replayed === 0,
			);
			const start = performance.now(),
				end = start + duration;
			const count = (rate * duration) / 1000;
			const firstOffer = ledger.offers.length;
			assert.ok(ledger.offers.length + count <= 90000);
			const offerThread = new OfferThreadMeter();
			for (let i = 0; i < count; i++) {
				const due = start + (i * 1000) / rate;
				await waitUntil(due, () => performance.now(), delay);
				healthy();
				if (pressureDisabled) break;
				poll();
				const issued = performance.now();
				offerThread.mark(issued);
				const id = ledger.offer(issued),
					{ bytes } = inputs.at(id);
				ledger.peak("offerLagMs", Math.max(0, issued - due));
				const call = app
					.emitEncoded(kind, payload(id, bytes), { id: String(id) })
					.then(
						() => ledger.outcome(id, performance.now(), "confirmed"),
						(cause) => {
							if (!(cause instanceof PublishOutcomeError)) throw cause;
							ledger.outcome(id, performance.now(), cause.outcome);
						},
					)
					.catch((cause) => {
						phaseError = cause;
					});
				pending.add(call);
				void call.finally(() => pending.delete(call));
				const credit = producer.publishWindow.snapshot();
				ledger.peak("producerCredits", credit.count);
				ledger.peak("producerCreditBytes", credit.bytes);
				ledger.peak("producerOutstanding", pending.size);
				if (i % 50 === 0)
					ledger.peak("parentHeapBytes", process.memoryUsage().heapUsed);
			}
			await delay(Math.max(0, end - performance.now()));
			await bounded(Promise.all(pending), 12000, "publish cohort timeout");
			await polling;
			healthy();
			const pacing = {
				...offerPacing(
					ledger.offers.slice(firstOffer).map((o) => o.start),
					start,
					rate,
					count,
					producer.publishWindow.limits.maxCount,
				),
				offerThread: offerThread.stop(),
			};
			if (pressureDisabled && pacing.omitted) {
				recordObservation({
					type: "ingress-capacity",
					backend,
					kind,
					scenario,
					phase,
					pacing,
					threshold: 0.75,
				});
				throw new Error(
					"broker memory pressure stopped the reference offer cohort",
				);
			}
			if (!pacing.valid) {
				recordObservation({
					type: "invalid-load-injection",
					backend,
					kind,
					scenario,
					phase,
					pacing,
				});
				throw new Error(
					"invalid offered workload: ingress pacing exceeded the prospective tolerance",
				);
			}
			const atCut = await oracle.sample();
			observe(atCut);
			let availability: number | undefined;
			let pendingSet: PendingSet | undefined;
			if (workersUnavailable) {
				assert.equal(
					[...ledger.effects.values()].reduce((n, e) => n + e.commits.size, 0),
					0,
				);
				const historyDeadline = performance.now() + 30000;
				while (ledger.native.length < atCut.records) {
					assert.ok(
						performance.now() < historyDeadline,
						"unread ingress-cut history",
					);
					healthy();
					await sample();
				}
				if (scenario === "reclaim") {
					assert.ok(fixture.deployment.system === "redis");
					const worker = resolveOptions(
						redisBrokerOptions(fixture.deployment, 4),
					);
					pendingSet = {
						worker: {
							readCount: worker.readCount,
							readTimeout: worker.readTimeout,
							reclaim: worker.reclaim,
						},
						...(await bounded(
							holdInDeadConsumer(
								fixture.deployment,
								atCut.records,
								worker.reclaim.minIdleTime,
							),
							worker.reclaim.minIdleTime + 10_000,
							"dead consumer setup deadline",
						)),
					};
				}
				availability = performance.now();
				recordObservation({
					type: "workers-unavailable",
					backend,
					kind,
					workersUnavailableMs: availability - start,
					atIngressCut: atCut.records,
					retainedLiveFrameBytes: ledger.native.reduce(
						(n, r) => n + r.frameBytes,
						0,
					),
					confirmed: ledger.offers.filter(
						(offer) => offer.outcome === "confirmed",
					).length,
					nativeStorageAtCut: atCut.resources,
					offers: ledger.offers.length,
					...(pendingSet && { pendingSet }),
				});
				await fleet.start(fixture.deployment, seed);
			}
			const deadline = performance.now() + maxDrainMs;
			for (;;) {
				healthy();
				pollResources();
				await sample();
				if (ledger.drained()) break;
				if (performance.now() >= deadline) {
					recordObservation({
						type: "unresolved",
						backend,
						kind,
						phase,
						records: ledger.records,
						observed: ledger.native.length,
						durableReceiptCounts: fleet.durableReceiptCounts(),
						cumulativeClientSettlements: ledger.clientEvidence(),
					});
					throw new Error("unreconciled workload at drain deadline");
				}
				await delay(50);
			}
			const drained = performance.now();
			assert.equal(ledger.parked, 0);
			assert.equal(ledger.replayed, 0);
			for (const scope of config.effects)
				ledger.reconcile(scope, fleet.dbPath(scope));
			const sampleResult = ledger.window(start, end, firstOffer);
			const firstConfirmedByScopeMs =
				availability === undefined ? {} : ledger.firstRecoveryMs(availability);
			await resourcePoll;
			healthy();
			const resourceObservation = await measureResources();
			recordObservation({
				type: "sample",
				backend,
				kind,
				scenario,
				phase,
				...sampleResult,
				pacing,
				plannedOffers: count,
				afterIngressDrainMs: Math.max(0, drained - end),
				pressureDisabled,
				actualOfferedInWindow: sampleResult.counts.offered,
				physicalRecordsAtCut: atCut.records,
				cumulativeNative: ledger.records,
				distinctEffects: [...ledger.effects].map(([scope, e]) => [
					scope,
					e.commits.size,
				]),
				cumulativeRedeliveries: ledger.redelivered,
				cumulativeClientSettlements: ledger.clientEvidence(),
				parking: ledger.parked,
				replay: ledger.replayed,
				cumulativePeaks: ledger.peaks,
				resourcesAfterDrain: resourceObservation,
				clockCalibrationErrorMs: fleet.clockErrorMs,
				...(availability !== undefined && {
					recovery: {
						ingressDuringDrain: 0,
						workersUnavailableMs: availability - start,
						nativeRecordsAtCut: atCut.records,
						retainedFrameBytes: ledger.native.reduce(
							(n, r) => n + r.frameBytes,
							0,
						),
						firstConfirmedByScopeMs,
						fullyDrainedMs: drained - availability,
						...(pendingSet && { pendingSet }),
					},
				}),
			});
			if (scenario !== "smoke") {
				assert.equal(
					sampleResult.counts.offered,
					count,
					"offered cohort missed its reference window",
				);
				assert.ok(
					sampleResult.counts.confirmed > 0,
					"reference workload made no confirmed progress",
				);
				assert.equal(sampleResult.counts.unfinishedPublish, 0);
				assert.equal(sampleResult.unfinishedEffect, 0);
				assert.equal(sampleResult.unfinishedSettlement, 0);
			}
			if (availability !== undefined) {
				assert.equal(
					atCut.records,
					count,
					"broker did not retain the full reference backlog",
				);
				assert.equal(
					sampleResult.counts.confirmed,
					count,
					"producer did not confirm the full reference backlog",
				);
				for (const scope of config.effects) {
					const ms = firstConfirmedByScopeMs[scope];
					assert.ok(
						typeof ms === "number" && ms <= 60000,
						`first confirmed settlement for ${scope} exceeded 60 seconds`,
					);
				}
				if (pendingSet)
					assert.equal(
						ledger.redelivered,
						count * config.effects.length,
						"each pending entry settles once through reclaim",
					);
			}
			if (phase !== "warmup") windows.push(sampleResult);
		}
		recordObservation({
			type: "spread",
			backend,
			kind,
			scenario,
			settledPerSecond: {
				min: Math.min(...windows.map((w) => w.settledPerSecond)),
				max: Math.max(...windows.map((w) => w.settledPerSecond)),
			},
		});
	} finally {
		await polling;
		await resourcePoll;
		await Promise.allSettled(pending);
	}
}
async function main() {
	const scenario = process.env.FLUME_WORKLOAD_CASE,
		backend = process.env.FLUME_WORKLOAD_BACKEND,
		kind = process.env.FLUME_WORKLOAD_KIND;
	assert.ok(
		scenario === "smoke" ||
			scenario === "steady" ||
			scenario === "burst" ||
			scenario === "backlog" ||
			scenario === "reclaim",
	);
	assert.ok(backend === "redis" || backend === "nats");
	assert.ok(
		scenario !== "reclaim" || backend === "redis",
		"the reclaim case holds a Redis pending set",
	);
	assert.ok(kind === "jobs" || kind === "events");
	await run(backend, kind, scenario);
}
void main().catch(reportFailure);
