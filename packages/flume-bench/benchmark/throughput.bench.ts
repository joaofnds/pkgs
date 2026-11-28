// Serious throughput/latency/ops benchmark over a full parameter matrix, with
// mitata. Compares Flume over Redis Streams (no Lua), Flume over NATS JetStream,
// and a BullMQ baseline.
//
// For each variant it reports:
//   - throughput  — msg/s from mitata's median op time (warmup + multiple samples),
//                   all three systems side by side
//   - latency     — per-message dispatch->process p50/p95/p99 (ms), under burst load
//   - redis ops   — data-plane commands per message + Lua (EVAL/EVALSHA) calls, from
//                   CONFIG RESETSTAT + INFO commandstats. Flume-Redis vs BullMQ only —
//                   it's a Redis-server metric; NATS has no equivalent here.
//
// BullMQ has no native broadcast, so broadcast is a Flume-only sub-sweep.
//
// Out of the default test path: `bun run nx bench @joaofnds/flume-bench`.
import { setTimeout as sleep } from "node:timers/promises";
import { bench, measure, run, summary } from "mitata";
import { createClient } from "redis";
import {
	natsAdmin,
	natsRuntime,
	redisAdminUrl,
	redisConnection,
	redisUrl,
} from "./bench-endpoints";
import {
	fixed,
	num,
	parseCommandStats,
	percentile,
	table,
} from "./bench-report";
import {
	type BenchSystem,
	BullSystem,
	FlumeSystem,
	NatsSystem,
	timedBatch,
	type Variant,
} from "./bench-systems";

// BENCH_FAST shrinks the matrix to one representative competing variant and skips
// the broadcast sub-sweep + headline, for quick before/after iteration on a change.
const FAST = process.env.BENCH_FAST !== undefined;
const PAYLOADS = FAST ? [1024] : [64, 1024, 16384];
const COUNTS = FAST ? [1000] : [1000, 10000];
const CONCURRENCY = FAST ? [16] : [4, 8, 16];

const SAMPLES = FAST
	? { warmup_samples: 1, min_samples: 2, max_samples: 3 }
	: { warmup_samples: 3, min_samples: 8, max_samples: 16 };

// Minimal surface we need from the maintenance client — decouples the matrix
// runner from node-redis's heavy RESP-pinned generic client type.
interface MaintClient {
	ping(): Promise<unknown>;
	sendCommand(args: string[]): Promise<unknown>;
}

interface VariantResult {
	readonly variant: Variant;
	readonly system: string;
	readonly msgPerSec: number;
	readonly opP99Ms: number;
	readonly latP50: number;
	readonly latP95: number;
	readonly latP99: number;
	readonly cmdsPerMsg: number;
	readonly luaPerMsg: number;
}

function progress(line: string): void {
	process.stderr.write(`${line}\n`);
}

function out(line: string): void {
	process.stdout.write(`${line}\n`);
}

// Retries the connect so the benchmark command (compose up, then Bun)
// doesn't race Redis accepting connections.
async function connectMaint() {
	for (let attempt = 0; attempt < 50; attempt++) {
		const client = createClient({
			url: redisAdminUrl,
			RESP: 2,
			socket: { reconnectStrategy: false, connectTimeout: 1000 },
		});
		try {
			await client.connect();
			return client;
		} catch {
			client.destroy();
			await sleep(200);
		}
	}
	throw new Error("benchmark Redis did not become ready");
}

async function throughput(
	system: BenchSystem,
	count: number,
): Promise<{ msgPerSec: number; opP99Ms: number }> {
	const stats = await measure(async function* () {
		yield { manual: async () => timedBatch(system) };
	}, SAMPLES);
	return { msgPerSec: count / (stats.p50 / 1e9), opP99Ms: stats.p99 / 1e6 };
}

async function latencyAndOps(
	system: BenchSystem,
	variant: Variant,
	maint: MaintClient,
): Promise<
	Pick<
		VariantResult,
		"latP50" | "latP95" | "latP99" | "cmdsPerMsg" | "luaPerMsg"
	>
> {
	await maint.sendCommand(["CONFIG", "RESETSTAT"]);
	await system.runBatch(true);
	const info = String(await maint.sendCommand(["INFO", "commandstats"]));
	await system.prune?.();
	const stats = parseCommandStats(info);
	const lat = system.takeLatencies();
	return {
		latP50: percentile(lat, 0.5),
		latP95: percentile(lat, 0.95),
		latP99: percentile(lat, 0.99),
		cmdsPerMsg: stats.total / variant.count,
		luaPerMsg: stats.lua / variant.count,
	};
}

async function measureSystem(
	system: BenchSystem,
	variant: Variant,
	maint: MaintClient,
): Promise<VariantResult> {
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => system.teardown());
	await system.setup(variant);
	const { msgPerSec, opP99Ms } = await throughput(system, variant.count);
	const tail = await latencyAndOps(system, variant, maint);
	return { variant, system: system.name, msgPerSec, opP99Ms, ...tail };
}

function label(v: Variant): string {
	const count = v.count >= 1000 ? `${v.count / 1000}k` : `${v.count}`;
	const payload = v.payload >= 1024 ? `${v.payload / 1024}KB` : `${v.payload}B`;
	return `${payload}/${count}/c${v.concurrency}`;
}

function competingMatrix(): Variant[] {
	const variants: Variant[] = [];
	for (const payload of PAYLOADS) {
		for (const count of COUNTS) {
			for (const concurrency of CONCURRENCY) {
				variants.push({ payload, count, concurrency, mode: "competing" });
			}
		}
	}
	return variants;
}

function orderedKeys(results: VariantResult[]): string[] {
	return [...new Set(results.map((r) => label(r.variant)))];
}

function pick(
	results: VariantResult[],
	key: string,
	system: string,
): VariantResult | undefined {
	return results.find((r) => label(r.variant) === key && r.system === system);
}

function printThroughput(results: VariantResult[]): void {
	const rows: string[][] = [];
	for (const key of orderedKeys(results)) {
		const flume = pick(results, key, "flume");
		const bull = pick(results, key, "bullmq");
		const nats = pick(results, key, "nats");
		if (flume === undefined || bull === undefined || nats === undefined)
			continue;
		rows.push([
			key,
			num(flume.msgPerSec),
			num(bull.msgPerSec),
			num(nats.msgPerSec),
			`${fixed(flume.msgPerSec / bull.msgPerSec)}x`,
			`${fixed(flume.msgPerSec / nats.msgPerSec)}x`,
		]);
	}
	out("\n## THROUGHPUT — competing (msg/s, higher is better)\n");
	out(
		table(
			[
				"payload/count/conc",
				"flume",
				"bullmq",
				"nats",
				"flume/bullmq",
				"flume/nats",
			],
			rows,
		),
	);
}

function printLatency(results: VariantResult[]): void {
	const rows: string[][] = [];
	for (const key of orderedKeys(results)) {
		const flume = pick(results, key, "flume");
		const bull = pick(results, key, "bullmq");
		const nats = pick(results, key, "nats");
		if (flume === undefined || bull === undefined || nats === undefined)
			continue;
		rows.push([
			key,
			fixed(flume.latP50),
			fixed(flume.latP95),
			fixed(flume.latP99),
			fixed(bull.latP50),
			fixed(bull.latP95),
			fixed(bull.latP99),
			fixed(nats.latP50),
			fixed(nats.latP95),
			fixed(nats.latP99),
		]);
	}
	out(
		"\n## LATENCY — competing, dispatch→process under burst (ms, lower is better)\n",
	);
	out(
		table(
			[
				"payload/count/conc",
				"f p50",
				"f p95",
				"f p99",
				"b p50",
				"b p95",
				"b p99",
				"n p50",
				"n p95",
				"n p99",
			],
			rows,
		),
	);
}

function printOps(results: VariantResult[]): void {
	const rows: string[][] = [];
	for (const key of orderedKeys(results)) {
		const flume = pick(results, key, "flume");
		const bull = pick(results, key, "bullmq");
		if (flume === undefined || bull === undefined) continue;
		rows.push([
			key,
			fixed(flume.cmdsPerMsg),
			fixed(flume.luaPerMsg),
			fixed(bull.cmdsPerMsg),
			fixed(bull.luaPerMsg),
		]);
	}
	out(
		"\n## REDIS OPS — competing, data-plane commands per message (Lua = EVAL/EVALSHA/FCALL)\n",
	);
	out(
		table(
			[
				"payload/count/conc",
				"f cmds/msg",
				"f lua/msg",
				"b cmds/msg",
				"b lua/msg",
			],
			rows,
		),
	);
}

function printBroadcast(results: VariantResult[]): void {
	const rows = results.map((r) => [
		`${label(r.variant)} ${r.variant.mode}`,
		num(r.msgPerSec),
		fixed(r.latP99),
		fixed(r.cmdsPerMsg),
	]);
	out("\n## BROADCAST — Flume only (BullMQ has no native broadcast)\n");
	out(table(["variant", "msg/s", "p99 lat(ms)", "cmds/msg"], rows));
}

// Warm V8/JIT and Redis connections before measuring so early matrix variants
// aren't penalized by cold-start relative to later ones.
async function warmup(): Promise<void> {
	const variant: Variant = {
		count: FAST ? 200 : 5000,
		payload: 1024,
		concurrency: 16,
		mode: "competing",
	};
	const systems: BenchSystem[] = [
		new FlumeSystem(redisUrl, redisAdminUrl),
		new BullSystem(redisConnection),
		new NatsSystem(natsRuntime, natsAdmin),
	];
	const rounds = FAST ? 1 : 3;
	for (const system of systems) {
		await using cleanup = new AsyncDisposableStack();
		cleanup.defer(() => system.teardown());
		await system.setup(variant);
		for (let i = 0; i < rounds; i++) {
			await system.runBatch(false);
			await system.prune?.();
		}
	}
	if (FAST) {
		const system = new FlumeSystem(redisUrl, redisAdminUrl);
		await using cleanup = new AsyncDisposableStack();
		cleanup.defer(() => system.teardown());
		await system.setup({ ...variant, count: 64, mode: "broadcast" });
		await system.runBatch(false);
		progress("Redis broadcast warmup confirmed 64 submitted originals");
	}
}

async function headline(): Promise<void> {
	const variant: Variant = {
		count: 10000,
		payload: 1024,
		concurrency: 16,
		mode: "competing",
	};
	const flume = new FlumeSystem(redisUrl, redisAdminUrl);
	const bull = new BullSystem(redisConnection);
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => flume.teardown());
	cleanup.defer(() => bull.teardown());
	await flume.setup(variant);
	await bull.setup(variant);
	out(`\n## HEADLINE — ${label(variant)} (mitata, native output)\n`);
	summary(() => {
		bench(`flume  ${label(variant)}`, async function* () {
			yield { manual: async () => timedBatch(flume) };
		});
		bench(`bullmq ${label(variant)}`, async function* () {
			yield { manual: async () => timedBatch(bull) };
		});
	});
	await run({ throw: true });
}

async function main(): Promise<void> {
	const maint = await connectMaint();
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => maint.close());

	progress("warming up (jit + connections) …");
	await warmup();

	const variants = competingMatrix();
	const results: VariantResult[] = [];
	let done = 0;
	for (const variant of variants) {
		progress(`[${++done}/${variants.length}] competing ${label(variant)} …`);
		results.push(
			await measureSystem(
				new FlumeSystem(redisUrl, redisAdminUrl),
				variant,
				maint,
			),
		);
		results.push(
			await measureSystem(new BullSystem(redisConnection), variant, maint),
		);
		results.push(
			await measureSystem(
				new NatsSystem(natsRuntime, natsAdmin),
				variant,
				maint,
			),
		);
	}

	const broadcast: VariantResult[] = [];
	if (!FAST) {
		for (const payload of PAYLOADS) {
			for (const mode of ["competing", "broadcast"] as const) {
				const variant: Variant = {
					count: 10000,
					payload,
					concurrency: 16,
					mode,
				};
				progress(`[broadcast] flume ${label(variant)} …`);
				broadcast.push(
					await measureSystem(
						new FlumeSystem(redisUrl, redisAdminUrl),
						variant,
						maint,
					),
				);
			}
		}
	}

	printThroughput(results);
	printLatency(results);
	printOps(results);
	if (!FAST) {
		printBroadcast(broadcast);
		await headline();
	}
}

main().then(
	() => process.exit(0),
	(error) => {
		process.stderr.write(`${error?.stack ?? error}\n`);
		process.exit(1);
	},
);
