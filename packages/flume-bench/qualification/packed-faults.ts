import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
	copyFile,
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import ts from "typescript";
import { faults } from "./fault-suites";
import { installPackages } from "./packed-install";

const exec = promisify(execFile);
const controllers = [
	"jetstream-generation-controller.ts",
	"redis-generation-cutover.ts",
	"redis-pressure-incident.ts",
];

export async function prepareFaults(consumer: string) {
	await copyFile("compose.yaml", join(consumer, "compose.yaml"));
	for (const folder of ["qualification", "benchmark", "examples"]) {
		const destination = join(consumer, folder);
		await mkdir(destination);
		for (const entry of await readdir(folder, { withFileTypes: true })) {
			const { name } = entry;
			const source = join(folder, name);
			if (entry.isDirectory()) {
				await cp(source, join(destination, name), { recursive: true });
				continue;
			}
			if (/\.(yaml|conf)$/.test(name))
				await copyFile(source, join(destination, name));
			if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
			const original = await readFile(source, "utf8");
			const { outputText } = ts.transpileModule(original, {
				compilerOptions: {
					target: ts.ScriptTarget.ES2022,
					module: ts.ModuleKind.CommonJS,
					esModuleInterop: true,
				},
			});
			await writeFile(
				join(destination, name.replace(/\.ts$/, ".js")),
				outputText,
			);
			if (folder === "qualification") {
				// The broker fixture hashes its sources and the controllers fork their .ts entry points.
				await writeFile(
					join(destination, name),
					controllers.includes(name) ? outputText : original,
				);
			}
		}
	}
	const support = join(consumer, "node_modules/@joaofnds/flume-test-support");
	await mkdir(support);
	await exec("bun", [
		"build",
		"../flume-test-support/src/index.ts",
		"--packages=external",
		"--target=node",
		"--format=cjs",
		"--outfile",
		join(support, "index.js"),
	]);
}

async function main() {
	const directory = await mkdtemp(join(tmpdir(), "flume-packed-faults-"));
	try {
		const { consumer, archives } = await installPackages(directory);
		await prepareFaults(consumer);
		const node = process.env.FLUME_FAULT_NODE ?? "node";
		const selected = process.argv.slice(2);
		for (const value of selected)
			assert.ok(faults.includes(value), "unknown packed fault suite");
		for (const name of selected.length ? selected : faults) {
			const failover =
				name === "redis-workload-failover" ||
				name === "jetstream-workload-failover";
			const wrapped =
				failover ||
				name === "host-outbox" ||
				name === "delivery-churn" ||
				name === "delivery-controls";
			const args = [
				...(wrapped ? ["benchmark/run-bench.js", node, "--expose-gc"] : []),
				`qualification/${name}.js`,
			];
			const cases: NodeJS.ProcessEnv[] = failover
				? ["jobs", "events"].flatMap((kind) =>
						["1", "2"].map((repetition) => ({
							FLUME_WORKLOAD_PROFILE: "replicated",
							FLUME_WORKLOAD_KIND: kind,
							FLUME_FAILOVER_REPETITION: repetition,
						})),
					)
				: [
						name === "delivery-controls"
							? { FLUME_WORKLOAD_PROFILE: "replicated" }
							: {},
					];
			for (const settings of cases) {
				const child = spawn(node, args, {
					cwd: consumer,
					stdio: "inherit",
					env: { ...process.env, ...settings },
				});
				const [code, signal] = await once(child, "exit");
				assert.equal(
					code,
					0,
					`${name} ${settings.FLUME_WORKLOAD_KIND ?? ""} ${settings.FLUME_FAILOVER_REPETITION ?? ""} failed ${signal ?? ""}`,
				);
			}
			console.log(
				JSON.stringify({
					type: "packed-fault",
					suite: name,
					node: (
						await exec(node, ["-p", "process.versions.node"])
					).stdout.trim(),
				}),
			);
		}
		console.log(
			JSON.stringify({
				type: "fault-archives",
				artifacts: archives.map(({ name, version, digest }) => ({
					name,
					version,
					digest,
				})),
			}),
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}
if (require.main === module)
	void main().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
