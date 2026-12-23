import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { arch, cpus, hostname, platform, release } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { packageManifest, packageRoot } from "./package-root";

const exec = promisify(execFile);
const fixtures = [
	"qualification/workload-compose.yaml",
	"qualification/workload-storage-compose.yaml",
];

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
function artifactHash(root: string) {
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
// The entry is a bundle of its local imports, so the harness is the bundle
// and the fixtures the run's brokers were started from.
function harnessHash() {
	const entry = process.argv[1];
	const source = process.cwd();

	assert.equal(
		process.env.COMPOSE_FILE,
		fixtures.join(":"),
		"unknown local Compose profile",
	);

	return createHash("sha256")
		.update(hashFiles(dirname(entry), [entry]))
		.update(
			hashFiles(
				source,
				[
					...fixtures,
					"qualification/fsync-delay/Dockerfile",
					"qualification/fsync-delay/fsync-delay.c",
					"qualification/nats-workload.conf",
					"benchmark/nats-bench-users.conf",
					"benchmark/run-bench.ts",
					"qualification/local-broker-lab.ts",
				].map((file) => join(source, file)),
			),
		)
		.digest("hex");
}
function loaded() {
	const redis = packageRoot("redis");
	const transport = packageRoot("@nats-io/transport-node");

	return {
		"@joaofnds/flume": packageRoot("@joaofnds/flume"),
		redis,
		"@redis/client": packageRoot("@redis/client", { from: redis }),
		"@nats-io/jetstream": packageRoot("@nats-io/jetstream"),
		"@nats-io/transport-node": transport,
		"@nats-io/nats-core": packageRoot("@nats-io/nats-core", {
			from: transport,
		}),
	};
}
export function environment() {
	return {
		host: hostname(),
		platform: platform(),
		osRelease: release(),
		arch: arch(),
		cpu: cpus()[0]?.model,
		runtime: process.versions,
		packages: Object.fromEntries(
			Object.entries(loaded()).map(([name, root]) => {
				const { version } = packageManifest(root);

				if (!name.startsWith("@joaofnds/")) return [name, { version }];

				return [name, { version, builtTreeSha256: artifactHash(root) }];
			}),
		),
		harnessSha256: harnessHash(),
	};
}
const storageScript = String.raw`printf 'delay=%s\nshim=%s\nfs=%s\n' "$FSYNC_DELAY_US" "$(grep -c fsync-delay.so /proc/1/maps)" "$(awk '$2 == "/data" { print $3 }' /proc/mounts)"`;
function storageRecord(stdout: string) {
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
