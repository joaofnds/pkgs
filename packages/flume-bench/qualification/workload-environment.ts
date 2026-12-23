import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { arch, cpus, hostname, platform, release } from "node:os";
import { dirname, join, relative } from "node:path";
import { packageManifest, packageRoot } from "./package-root";

const COMPOSE_FILES = [
	"qualification/workload-compose.yaml",
	"qualification/workload-storage-compose.yaml",
];
const FIXTURE_FILES = [
	...COMPOSE_FILES,
	"qualification/fsync-delay/Dockerfile",
	"qualification/fsync-delay/fsync-delay.c",
	"qualification/nats-workload.conf",
	"benchmark/nats-bench-users.conf",
	"benchmark/run-bench.ts",
	"qualification/local-broker-lab.ts",
];

export function environment() {
	return {
		host: hostname(),
		platform: platform(),
		osRelease: release(),
		arch: arch(),
		cpu: cpus()[0]?.model,
		runtime: process.versions,
		packages: Object.fromEntries(
			Object.entries(loadedPackages()).map(([name, root]) => [
				name,
				packageRecord(name, root),
			]),
		),
		harnessSha256: harnessHash(process.argv[1]),
	};
}

function loadedPackages(): Record<string, string> {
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

function packageRecord(name: string, root: string) {
	const { version } = packageManifest(root);
	if (!name.startsWith("@joaofnds/")) return { version };

	return { version, builtTreeSha256: builtTreeHash(root) };
}

function builtTreeHash(root: string): string {
	const built = readdirSync(join(root, "dist"), {
		recursive: true,
		withFileTypes: true,
	}).filter((entry) => entry.isFile());

	assert.ok(built.length);

	return hashFiles(root, [
		join(root, "package.json"),
		...built.map(({ parentPath, name }) => join(parentPath, name)),
	]);
}

/** Hashes what produced the figures: `bundle`, which holds every local import of the entry, and the files the run's brokers started from. */
function harnessHash(bundle: string): string {
	const source = process.cwd();

	assert.equal(
		process.env.COMPOSE_FILE,
		COMPOSE_FILES.join(":"),
		"unknown local Compose profile",
	);

	return createHash("sha256")
		.update(hashFiles(dirname(bundle), [bundle]))
		.update(
			hashFiles(
				source,
				FIXTURE_FILES.map((file) => join(source, file)),
			),
		)
		.digest("hex");
}

function hashFiles(base: string, files: readonly string[]): string {
	const hash = createHash("sha256");

	for (const file of files.toSorted()) {
		const bytes = readFileSync(file);

		hash
			.update(JSON.stringify([relative(base, file), bytes.length]))
			.update(bytes);
	}

	return hash.digest("hex");
}
