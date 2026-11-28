import {
	natsAdmin,
	natsRuntime,
	natsUrl,
	redisAdminUrl,
	redisUrl,
} from "./bench-endpoints";
// Saturation harness: ramp concurrent producer+consumer worker threads against
// each backend until either the client (Node) or the backend (redis / nats)
// saturates its CPU, and report which. Distinct from throughput.bench.ts
// (the single-process mitata comparison) — this one is multi-core and answers
// "where is the ceiling, and who owns it".
//
// Per (system, topology, W): spawn W consumers, then W producers (consumers
// first so startFrom:new misses nothing). Producers publish flat-out; the
// orchestrator pauses them whenever the unconsumed backlog crosses a high-water
// mark, so memory stays bounded while throughput is still backend-limited. After
// a warmup, measure steady-state processed/s over a window while sampling client
// and backend CPU.
//
// Out of the default test path: `bun run nx bench:sat @joaofnds/flume-bench`.

import { cpus } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { inspect } from "node:util";
import { Worker } from "node:worker_threads";
import { fixed, num, table } from "./bench-report";
import {
	declarationFor,
	provisionNats,
	provisionRedis,
} from "./bench-topology";
import { resolveContainer, sampleContainerCores } from "./sat-metrics";
import { type SaturationTopology, saturationRamp } from "./sat-ramp";
import { confirmedPerSecond, takeSnapshot } from "./sat-snapshot";
import { submissionLedger } from "./sat-submissions";
import type { SystemKind, WorkerConfig, WorkerToMain } from "./sat-types";

const CORES = cpus().length;
const FAST = process.env.SAT_FAST !== undefined;

const SYSTEMS: ReadonlyArray<{
	readonly name: string;
	readonly system: SystemKind;
	readonly url: string;
	readonly service: string;
}> = [
	{
		name: "redis",
		system: "redis",
		url: redisUrl,
		service: "redis",
	},
	{
		name: "nats",
		system: "nats",
		url: natsUrl,
		service: "nats",
	},
];

const TOPOLOGIES = ["independent", "shared"] as const;
const PAYLOAD = 64;
const READ_COUNT = 4;
const PUB_INFLIGHT = 16;
const WARMUP_MS = FAST ? 500 : 3000;
const MEASURE_MS = FAST ? 1000 : 5000;
const SAMPLES = FAST ? 1 : 3;
const BACKLOG_HIGH = 400_000;
const BACKLOG_LOW = 150_000;

interface Row {
	readonly W: number;
	readonly throughput: number;
	readonly acknowledgements: number;
	readonly clientCores: number;
	readonly backendCores: number;
	readonly bound: string;
}

const epoch = (): number => performance.timeOrigin + performance.now();

const SATURATED = 0.7;

function saturationLabel(clientFrac: number, backendFrac: number): string {
	if (backendFrac >= SATURATED) return "backend cpu";
	if (clientFrac >= SATURATED) return "client cpu";
	return "unsaturated";
}

function progress(line: string): void {
	process.stderr.write(`${line}\n`);
}

function out(line: string): void {
	process.stdout.write(`${line}\n`);
}

class Fleet {
	private readonly workers: Array<{
		worker: Worker;
		exit: Promise<number>;
		role: WorkerConfig["role"];
	}> = [];
	private readonly failure = Promise.withResolvers<never>();
	private readonly published = new Map<number, number>();
	private readonly processed = new Map<number, number>();
	private failed?: Error;
	private closing = false;
	private paused = false;
	private nextId = 0;
	private snapshotRound = 0;

	constructor() {
		void this.failure.promise.catch(() => {});
	}

	private fail(error: Error): void {
		this.failed ??= error;
		this.failure.reject(error);
	}

	watch<T>(work: Promise<T>): Promise<T> {
		return Promise.race([this.failure.promise, work]);
	}

	spawn(cfg: WorkerConfig): Promise<void> {
		const id = this.nextId++;
		this.published.set(id, 0);
		this.processed.set(id, 0);
		const worker = new Worker(join(__dirname, "sat-worker.ts"), {
			workerData: cfg,
			env: {
				...process.env,
				FLUME_LAB_PASSWORD: "",
				FLUME_BENCH_BULL_PASSWORD: "",
			},
		});
		const exit = new Promise<number>((resolve) =>
			worker.once("exit", (code) => {
				resolve(code);
				if (!this.closing || code !== 0)
					this.fail(new Error(`worker ${id} exited with status ${code}`));
			}),
		);
		this.workers.push({ worker, exit, role: cfg.role });

		const ready = Promise.withResolvers<void>();
		worker.on("message", (msg: WorkerToMain) => {
			if (msg.type === "stat") {
				this.published.set(id, msg.published);
				this.processed.set(id, msg.processed);
			} else if (msg.type === "ready") {
				ready.resolve();
			} else if (msg.type === "error") {
				this.fail(new Error(`worker ${id} ${cfg.role} failed: ${msg.message}`));
			}
		});
		worker.on("error", (error) => {
			const message = error instanceof Error ? error.message : String(error);
			this.fail(new Error(`worker ${id} failed: ${message}`));
		});
		const deadline = setTimeout(
			() => ready.reject(new Error(`benchmark ${cfg.role} startup timed out`)),
			30_000,
		);
		return this.watch(ready.promise).finally(() => clearTimeout(deadline));
	}

	snapshot() {
		const consumers = this.workers
			.filter((item) => item.role === "consumer")
			.map((item) => item.worker);
		return takeSnapshot(consumers, ++this.snapshotRound, this.failure.promise);
	}

	backlog(): number {
		return sum(this.published) - sum(this.processed);
	}

	setPaused(value: boolean): void {
		if (this.paused === value) return;
		this.paused = value;
		for (const { worker, role } of this.workers) {
			if (role !== "producer") continue;
			worker.postMessage({ type: value ? "pause" : "resume" });
		}
	}

	async stopAll(): Promise<void> {
		this.closing = true;
		const stops = async (role: WorkerConfig["role"]) => {
			const results = await Promise.allSettled(
				this.workers
					.filter((item) => item.role === role)
					.map(async ({ worker, exit }) => {
						const deadline = AbortSignal.timeout(10_000);
						const expired = () => {
							void worker.terminate();
						};
						deadline.addEventListener("abort", expired, { once: true });
						try {
							worker.postMessage({ type: "stop" });
							const code = await exit;
							if (deadline.aborted || code !== 0)
								throw new Error(
									`benchmark ${role} failed shutdown (exit ${code})`,
								);
						} finally {
							deadline.removeEventListener("abort", expired);
						}
					}),
			);
			const errors = results.flatMap((item) =>
				item.status === "rejected" ? [item.reason] : [],
			);
			if (errors.length)
				throw new AggregateError(errors, "benchmark worker shutdown failed");
		};
		try {
			await stops("producer");
		} finally {
			await stops("consumer");
		}
		if (this.failed) throw this.failed;
	}
}

function sum(map: Map<number, number>): number {
	let total = 0;
	for (const value of map.values()) total += value;
	return total;
}

function topicFor(topology: SaturationTopology, index: number): string {
	return topology === "independent" ? `sat-${index}` : "sat-shared";
}

function subNameFor(topology: SaturationTopology, topic: string): string {
	return topology === "independent" ? topic : "shared";
}

async function runStep(
	system: SystemKind,
	url: string,
	containerId: string,
	topology: SaturationTopology,
	workers: number,
): Promise<Row> {
	const topics = Array.from(
		{ length: topology === "shared" ? 1 : workers },
		(_, i) => {
			const name = topicFor(topology, i);
			return {
				name,
				subscriptions: [{ name: subNameFor(topology, name), maxAttempts: 1 }],
			};
		},
	);
	const declaration = declarationFor(topics);
	await using cleanup = new AsyncDisposableStack();
	const fixture =
		system === "redis"
			? await provisionRedis(declaration, url, redisAdminUrl)
			: await provisionNats(
					declaration,
					natsRuntime,
					natsAdmin,
					Math.floor(((FAST ? 64 : 512) * 1024 ** 2) / topics.length),
				);
	cleanup.defer(() => fixture.close());
	const ledger = submissionLedger(workers);
	const fleet = new Fleet();
	cleanup.defer(() => fleet.stopAll());
	for (let i = 0; i < workers; i++) {
		const topic = topicFor(topology, i);
		await fleet.spawn({
			role: "consumer",
			deployment: fixture.deployment,
			ledger,
			producerIndex: i,
			topology,
			topic,
			subName: subNameFor(topology, topic),
			payload: PAYLOAD,
			readCount: READ_COUNT,
			pubInflight: PUB_INFLIGHT,
			consumerName: `sat-c${i}`,
		});
	}
	for (let i = 0; i < workers; i++) {
		const topic = topicFor(topology, i);
		await fleet.spawn({
			role: "producer",
			deployment: fixture.deployment,
			ledger,
			producerIndex: i,
			topology,
			topic,
			subName: subNameFor(topology, topic),
			payload: PAYLOAD,
			readCount: READ_COUNT,
			pubInflight: PUB_INFLIGHT,
			consumerName: `sat-p${i}`,
		});
	}

	const throttle = setInterval(() => {
		const backlog = fleet.backlog();
		if (backlog > BACKLOG_HIGH) fleet.setPaused(true);
		else if (backlog < BACKLOG_LOW) fleet.setPaused(false);
	}, 100);

	cleanup.defer(() => clearInterval(throttle));
	await fleet.watch(sleep(WARMUP_MS));

	const start = await fleet.snapshot();
	const t0 = epoch();
	const cpu0 = process.cpuUsage();
	const sampling = new AbortController();
	const sampler = (async () => {
		const cores: number[] = [];
		for (let i = 0; i < SAMPLES; i++) {
			cores.push(await sampleContainerCores(containerId, sampling.signal));
		}
		return cores;
	})();
	const window = Promise.all([
		sampler,
		sleep(MEASURE_MS, undefined, { signal: sampling.signal }),
	]);
	let samples: number[];
	try {
		[samples] = await fleet.watch(window);
	} finally {
		sampling.abort();
		await Promise.allSettled([window, sampler]);
	}
	const cpu1 = process.cpuUsage(cpu0);
	const wallMs = epoch() - t0;
	const end = await fleet.snapshot();
	const throughput = confirmedPerSecond(start, end);
	const acknowledgements = confirmedPerSecond(start, end, "acknowledged");
	const clientCores = (cpu1.user + cpu1.system) / 1000 / wallMs;
	const backendCores =
		samples.length > 0
			? samples.reduce((a, b) => a + b, 0) / samples.length
			: 0;
	// Redis runs commands on one thread, so its ceiling is ~1 core; nats is
	// multi-threaded and can spread across the box. A side is the bottleneck only
	// once it nears ITS ceiling; if neither does yet throughput has stopped
	// scaling, the limit is serialization/contention (e.g. nats's one catch-all
	// stream), not CPU — labelled "unsaturated".
	const backendCeiling = system === "redis" ? 1 : CORES;
	const bound = saturationLabel(
		clientCores / CORES,
		backendCores / backendCeiling,
	);
	return {
		W: workers,
		throughput,
		acknowledgements,
		clientCores,
		backendCores,
		bound,
	};
}

function printCurve(
	name: string,
	topology: SaturationTopology,
	rows: Row[],
): void {
	out(`\n## SATURATION — ${name} / ${topology} (${PAYLOAD}B payload)\n`);
	out(
		table(
			[
				"workers",
				"unique/s",
				"acks/s",
				"client cores",
				"backend cores",
				"bound by",
			],
			rows.map((r) => [
				String(r.W),
				num(r.throughput),
				num(r.acknowledgements),
				fixed(r.clientCores),
				fixed(r.backendCores),
				r.bound,
			]),
		),
	);
}

function printPeaks(
	peaks: Array<{ name: string; topology: SaturationTopology; row: Row }>,
): void {
	out("\n## PEAK — best sustained throughput per system × topology\n");
	out(
		table(
			[
				"system",
				"topology",
				"peak unique/s",
				"@workers",
				"client cores",
				"backend cores",
				"bound by",
			],
			peaks.map((p) => [
				p.name,
				p.topology,
				num(p.row.throughput),
				String(p.row.W),
				fixed(p.row.clientCores),
				fixed(p.row.backendCores),
				p.row.bound,
			]),
		),
	);
}

async function main(): Promise<void> {
	progress(`cores=${CORES}  payload=${PAYLOAD}B`);
	out(
		`legend — bound by: "backend cpu" = server core ≥${SATURATED * 100}% of its ceiling (redis=1 thread, nats=${CORES}); "client cpu" = Bun ≥${SATURATED * 100}% of ${CORES} cores; "unsaturated" = neither, so the limit is serialization/contention or the ramp ran out.`,
	);
	const containers = new Map<string, string>();
	for (const sys of SYSTEMS)
		containers.set(sys.name, resolveContainer(sys.service));

	const peaks: Array<{ name: string; topology: SaturationTopology; row: Row }> =
		[];
	for (const sys of SYSTEMS) {
		const containerId = containers.get(sys.name);
		if (containerId === undefined) continue;
		for (const topology of TOPOLOGIES) {
			const rows: Row[] = [];
			let best = 0;
			let plateau = 0;
			for (const workers of saturationRamp(CORES, FAST, topology)) {
				progress(`[${sys.name}/${topology}] W=${workers} …`);
				const row = await runStep(
					sys.system,
					sys.url,
					containerId,
					topology,
					workers,
				);
				rows.push(row);
				if (row.throughput < best * 1.05) plateau += 1;
				else plateau = 0;
				best = Math.max(best, row.throughput);
				if (plateau >= 2) {
					progress(`  plateau reached — stopping ramp`);
					break;
				}
			}
			printCurve(sys.name, topology, rows);
			const peak = rows.reduce((a, b) => (b.throughput > a.throughput ? b : a));
			peaks.push({ name: sys.name, topology, row: peak });
		}
	}
	printPeaks(peaks);
}

main().then(
	() => process.exit(0),
	(error) => {
		process.stderr.write(`${inspect(error, { depth: 4, showHidden: true })}\n`);
		process.exit(1);
	},
);
