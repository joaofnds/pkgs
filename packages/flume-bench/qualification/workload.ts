import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { installPackages } from "./packed-install";

// The measurement and its four replicas resolve one private copy of every workspace
// package. Later builds in this checkout cannot replace a module between cells.
async function main() {
	const directory = await mkdtemp(join(tmpdir(), "flume-workload-artifact-"));
	try {
		const { consumer, archives } = await installPackages(directory);
		console.log(
			JSON.stringify({
				type: "workload-archives",
				artifacts: archives.map(({ name, version, digest }) => ({
					name,
					version,
					digest,
				})),
			}),
		);
		await promisify(execFile)(
			process.execPath,
			[
				"build",
				join(__dirname, "workload-run.ts"),
				join(__dirname, "workload-replica.ts"),
				"--packages=external",
				"--format=cjs",
				"--target=node",
				"--outdir",
				consumer,
				"--entry-naming=[name].js",
			],
			{ timeout: 30000 },
		);
		const selectedRuntime = process.env.FLUME_WORKLOAD_RUNTIME ?? "node";
		assert.ok(
			selectedRuntime === "node" || selectedRuntime === "bun",
			"select node or bun from PATH",
		);
		const runtime = process.env.FLUME_RELEASE_ARCHIVES
			? process.env.FLUME_QUALIFICATION_NODES
			: selectedRuntime;
		assert.ok(runtime, "missing workload Node executable");
		const selected = (
			value: string | undefined,
			choices: string[],
			defaults: string[],
		) => {
			if (value === undefined) return defaults;
			assert.ok(choices.includes(value), "unknown workload selector");
			return [value];
		};
		const cases =
			process.env.FLUME_WORKLOAD_CASE === "full"
				? ["burst", "steady", "backlog"]
				: selected(
						process.env.FLUME_WORKLOAD_CASE,
						["smoke", "steady", "burst", "backlog", "reclaim"],
						["smoke"],
					);
		const backendChoices = cases.includes("reclaim")
			? ["redis"]
			: ["redis", "nats"];
		const backends = selected(
			process.env.FLUME_WORKLOAD_BACKEND,
			backendChoices,
			backendChoices,
		);
		const kinds = selected(
			process.env.FLUME_WORKLOAD_KIND,
			["jobs", "events"],
			["jobs", "events"],
		);
		const pkg = join(__dirname, "..");
		let child: ReturnType<typeof spawn> | undefined,
			interrupted = false;
		const stop = () => {
			interrupted = true;
			child?.kill("SIGTERM");
		};
		process.on("SIGINT", stop);
		process.on("SIGTERM", stop);
		try {
			for (const scenario of cases)
				for (const backend of backends)
					for (const kind of kinds) {
						if (interrupted) throw new Error("qualification interrupted");
						child = spawn(
							process.execPath,
							[
								join(pkg, "benchmark", "run-bench.ts"),
								...(process.env.FLUME_WORKLOAD_PROFILE === "replicated"
									? [
											backend === "redis"
												? "--controlled-fsync"
												: "--nats-tmpfs",
										]
									: []),
								runtime,
								join(consumer, "workload-run.js"),
							],
							{
								cwd: pkg,
								stdio: "inherit",
								env: {
									...process.env,
									FLUME_WORKLOAD_CASE: scenario,
									FLUME_WORKLOAD_BACKEND: backend,
									FLUME_WORKLOAD_KIND: kind,
								},
							},
						);
						const [code, signal] = await once(child, "exit");
						child = undefined;
						if (code !== 0 || signal) {
							console.error(
								JSON.stringify({
									type: "cell-failure",
									scenario,
									backend,
									kind,
									code,
									signal,
								}),
							);
							process.exitCode = 1;
						}
					}
		} finally {
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}
void main().catch((cause) => {
	console.error(cause);
	process.exitCode = 1;
});
