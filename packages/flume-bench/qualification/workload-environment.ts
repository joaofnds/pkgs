import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { arch, cpus, hostname, platform, release } from "node:os";
import { dirname, join } from "node:path";
import { filesUnder, hashFiles } from "./hash-files";
import { packageManifest, packageRoot } from "./package-root";
import { WORKLOAD_COMPOSE_FILES } from "./workload-compose-files";

const FIXTURE_FILES = [
	...WORKLOAD_COMPOSE_FILES,
	"qualification/fsync-delay/Dockerfile",
	"qualification/fsync-delay/fsync-delay.c",
	"qualification/nats-workload.conf",
	"benchmark/nats-bench-users.conf",
	"benchmark/run-bench.ts",
	"benchmark/run-until-interrupted.ts",
	"benchmark/until-replicated.ts",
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
				packageRecord({ name, root }),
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

function packageRecord({
	name,
	root,
}: {
	readonly name: string;
	readonly root: string;
}) {
	const { version } = packageManifest(root);

	if (!name.startsWith("@joaofnds/")) return { version };

	return { version, builtTreeSha256: builtTreeHash(root) };
}

function builtTreeHash(root: string): string {
	const built = filesUnder(join(root, "dist"));

	assert.ok(built.length);

	return hashFiles(root, [join(root, "package.json"), ...built]);
}

function harnessHash(bundle: string): string {
	const source = process.cwd();

	assert.equal(
		process.env.COMPOSE_FILE,
		WORKLOAD_COMPOSE_FILES.join(":"),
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
