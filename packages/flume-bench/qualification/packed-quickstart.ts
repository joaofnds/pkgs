import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { reportFailure } from "./failure-report";
import { recordObservation } from "./observations";
import { installPackages } from "./packed-install";

async function run() {
	const directory = await mkdtemp(join(tmpdir(), "flume-qualified-install-"));
	try {
		const { consumer, archives } = await installPackages(directory);
		const nodes = process.env.FLUME_QUALIFICATION_NODES?.split(delimiter) ?? [
			"node",
		];
		assert.ok(
			nodes.length && nodes.every(Boolean),
			"supply Node executables separated by the platform path delimiter",
		);
		for (const name of ["packed-quickstart.cjs", "packed-tuning.cjs"])
			await copyFile(join("examples", name), join(consumer, name));
		const controller = join(consumer, "packed-quickstart-consumer.cjs");
		await promisify(execFile)("bun", [
			"build",
			"qualification/packed-quickstart-consumer.ts",
			"--target=node",
			"--format=cjs",
			"--packages=external",
			"--outfile",
			controller,
		]);
		for (const node of nodes) {
			const child = spawn(node, [controller], {
				cwd: consumer,
				stdio: "inherit",
				env: { ...process.env, NODE_PATH: "" },
			});
			const [code, signal] = await once(child, "close");
			assert.equal(
				code,
				0,
				`packed operator and consumer exited ${signal ?? code}`,
			);
		}
		recordObservation({
			artifacts: archives.map(({ name, version, digest }) => ({
				name,
				version,
				digest,
			})),
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}
void run().catch(reportFailure);
