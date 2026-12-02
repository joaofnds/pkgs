import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { arch, cpus, hostname, platform, release } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";

const exec = promisify(execFile);
export function rootOf(name: string, from?: string) {
	let current = dirname(
		require.resolve(name, from ? { paths: [from] } : undefined),
	);
	while (
		!existsSync(join(current, "package.json")) ||
		JSON.parse(readFileSync(join(current, "package.json"), "utf8")).name !==
			name
	) {
		const parent = dirname(current);
		assert.notEqual(current, parent, "package metadata missing");
		current = parent;
	}
	return current;
}
function hashFiles(base: string, files: string[]) {
	const hash = createHash("sha256");
	for (const file of files.sort()) {
		const bytes = readFileSync(file);
		hash
			.update(JSON.stringify([relative(base, file), bytes.length]))
			.update(bytes);
	}
	return hash.digest("hex");
}
export const libraries = [
	"@joaofnds/flume",
	"@joaofnds/flume-redis",
	"@joaofnds/flume-nats",
	"@joaofnds/throughput",
];
export const peers = [
	"redis",
	"@nats-io/nats-core",
	"@nats-io/jetstream",
	"@nats-io/transport-node",
];
export function artifactHash(root: string) {
	const files = readdirSync(join(root, "dist"), {
		recursive: true,
		withFileTypes: true,
	}).filter((entry) => entry.isFile());
	assert.ok(files.length);
	return hashFiles(root, [
		join(root, "package.json"),
		...files.map((e) => join(e.parentPath, e.name)),
	]);
}
function harnessHash(companions: string[]) {
	const entry = process.argv[1];
	const dir = dirname(entry);
	if (basename(dir) === "qualification") {
		const root = dirname(dir);
		const files = ["qualification", "benchmark", "examples"].flatMap(
			(folder) => {
				const path = join(root, folder);
				return readdirSync(path)
					.filter((name) => /\.(js|ts|conf|yaml)$/.test(name))
					.map((name) => join(path, name));
			},
		);
		return hashFiles(root, [
			...files,
			...["Dockerfile", "fsync-delay.c"].map((name) =>
				join(dir, "fsync-delay", name),
			),
			join(root, "compose.yaml"),
			join(root, "node_modules/@joaofnds/flume-test-support/index.js"),
		]);
	}
	// The standalone workload driver and worker bundle their local imports.
	const source = process.cwd();
	const fixtures = process.env.COMPOSE_FILE?.split(":") ?? [];
	const replicated = fixtures[0] === "qualification/workload-compose.yaml";
	const qualifiedStorage =
		fixtures[1] === "qualification/workload-storage-compose.yaml";
	assert.ok(
		(fixtures.length === 1 && (replicated || fixtures[0] === "compose.yaml")) ||
			(fixtures.length === 2 && replicated && qualifiedStorage),
		"unknown local Compose profile",
	);
	return createHash("sha256")
		.update(
			hashFiles(dir, [entry, ...companions.map((name) => join(dir, name))]),
		)
		.update(
			hashFiles(source, [
				...fixtures.map((fixture) => join(source, fixture)),
				...(qualifiedStorage
					? ["Dockerfile", "fsync-delay.c"].map((name) =>
							join(source, "qualification/fsync-delay", name),
						)
					: []),
				join(source, "benchmark/run-bench.ts"),
				join(source, "qualification/local-broker-lab.ts"),
				join(source, "benchmark/nats-bench-users.conf"),
				join(
					source,
					replicated
						? "qualification/nats-workload.conf"
						: "benchmark/nats-bench.conf",
				),
			]),
		)
		.digest("hex");
}
export function environment(companions = ["workload-replica.js"]) {
	const names = [...libraries, ...peers, "@redis/client"];
	return {
		host: hostname(),
		platform: platform(),
		osRelease: release(),
		arch: arch(),
		cpu: cpus()[0]?.model,
		runtime: process.versions,
		packages: Object.fromEntries(
			names.map((name) => {
				const root = rootOf(
						name,
						name === "@redis/client" ? rootOf("redis") : undefined,
					),
					manifest = join(root, "package.json");
				const version = JSON.parse(readFileSync(manifest, "utf8")).version;
				if (!name.startsWith("@joaofnds/")) return [name, { version }];
				return [name, { version, builtTreeSha256: artifactHash(root) }];
			}),
		),
		harnessSha256: harnessHash(companions),
	};
}
const storageScript = String.raw`printf 'delay=%s\nshim=%s\nfs=%s\n' "$FSYNC_DELAY_US" "$(grep -c fsync-delay.so /proc/1/maps)" "$(awk '$2 == "/data" { print $3 }' /proc/mounts)"`;
export function storageRecord(stdout: string) {
	const field = (name: string) =>
		stdout.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1] ?? "";
	return {
		fsyncDelayUs: Number(field("delay")),
		shimLoaded: Number(field("shim")) > 0,
		dataFilesystem: field("fs"),
	};
}
export const qualifiedRedisStore = {
	fsyncDelayUs: 1000,
	shimLoaded: true,
	dataFilesystem: "tmpfs",
};
export const qualifiedNatsStore = {
	fsyncDelayUs: 0,
	shimLoaded: false,
	dataFilesystem: "tmpfs",
};
export function redisStorage() {
	return storageOf(["primary", "replica"]);
}
export function natsStorage() {
	return storageOf(["nats-a", "nats-b", "nats-c"]);
}
async function storageOf(services: string[]) {
	const nodes = await Promise.all(
		services.map(async (service) => {
			const { stdout } = await exec(
				"docker",
				[
					"compose",
					"exec",
					"-T",
					"--privileged",
					service,
					"sh",
					"-c",
					storageScript,
				],
				{ timeout: 5000 },
			);
			return [service, storageRecord(stdout)] as const;
		}),
	);
	return Object.fromEntries(nodes);
}
export async function resources(
	pids: number[],
	backend: "redis" | "nats",
	replicated: boolean,
) {
	const services =
		backend === "redis"
			? replicated
				? ["primary", "replica"]
				: ["redis"]
			: replicated
				? ["nats-a", "nats-b", "nats-c"]
				: ["nats"];
	const { stdout: sockets } = await exec(
		"lsof",
		[
			"-nP",
			"-a",
			"-p",
			[process.pid, ...pids].join(","),
			"-iTCP",
			"-sTCP:ESTABLISHED",
			"-Ff",
		],
		{ timeout: 5000 },
	);
	const nodes = await Promise.all(
		services.map(async (service) => {
			const { stdout } = await exec(
				"docker",
				[
					"compose",
					"exec",
					"-T",
					service,
					"sh",
					"-c",
					"du -sk /data && cat /proc/1/status",
				],
				{ timeout: 5000 },
			);
			const disk = Number(stdout.match(/^(\d+)\s+\/data/m)?.[1]),
				rss = Number(stdout.match(/^VmRSS:\s+(\d+) kB/m)?.[1]);
			assert.ok(Number.isFinite(disk) && Number.isFinite(rss));
			return [
				service,
				{ diskBytes: disk * 1024, rssBytes: rss * 1024 },
			] as const;
		}),
	);
	return {
		harnessAndWorkerTcp: sockets.split("\n").filter((l) => l.startsWith("f"))
			.length,
		nodes: Object.fromEntries(nodes),
	};
}
export interface ResourceRequest {
	pids: number[];
	backend: "redis" | "nats";
	replicated: boolean;
}
type ResourceReply =
	{ measured: Awaited<ReturnType<typeof resources>> } | { failure: unknown };
// Starting a process blocks the calling thread for a time that grows with its memory,
// so the sampler starts lsof and docker on a worker, away from the paced offer loop.
export class ResourceSampler {
	readonly #worker: Worker;
	readonly #target: Omit<ResourceRequest, "pids">;
	#measuring = false;
	#failure: unknown;
	constructor(entry: string, target: Omit<ResourceRequest, "pids">) {
		this.#worker = new Worker(entry);
		// A worker that fails while idle would otherwise crash the run before its cleanup.
		this.#worker.on("error", (failure) => {
			this.#failure ??= failure;
		});
		this.#target = target;
	}
	async measure(pids: number[]) {
		if (this.#failure) throw this.#failure;
		const request: ResourceRequest = { pids, ...this.#target };
		assert.ok(!this.#measuring, "one resource sample at a time");
		this.#measuring = true;
		this.#worker.postMessage(request);
		const [reply]: ResourceReply[] = await once(
			this.#worker,
			"message",
		).finally(() => {
			this.#measuring = false;
		});
		if ("failure" in reply) throw reply.failure;
		return reply.measured;
	}
	async close() {
		await this.#worker.terminate();
	}
}
