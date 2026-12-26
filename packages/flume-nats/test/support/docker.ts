import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const PACKAGE_ROOT = join(import.meta.dirname, "../..");
const DEADLINE_MS = 30_000;

export async function docker(
	...args: string[]
): Promise<{ readonly stdout: string; readonly stderr: string }> {
	const { stdout, stderr } = await run("docker", args, {
		cwd: PACKAGE_ROOT,
		timeout: DEADLINE_MS,
	});
	return { stdout: stdout.trimEnd(), stderr };
}
