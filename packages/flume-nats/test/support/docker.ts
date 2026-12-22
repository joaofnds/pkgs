import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const PACKAGE_ROOT = join(__dirname, "../..");
const DEADLINE_MS = 30_000;

/** What one docker command wrote, run where the package's compose file is. */
export function docker(
	...args: string[]
): Promise<{ readonly stdout: string; readonly stderr: string }> {
	return run("docker", args, { cwd: PACKAGE_ROOT, timeout: DEADLINE_MS });
}
