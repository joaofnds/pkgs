import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const PACKAGE_ROOT = join(__dirname, "../..");
const DEADLINE_MS = 30_000;

/** What one docker command wrote, run where the package's compose file is. `stdout` ends without its line break, so a command that prints one value gives that value. */
export async function docker(
	...args: string[]
): Promise<{ readonly stdout: string; readonly stderr: string }> {
	const { stdout, stderr } = await run("docker", args, {
		cwd: PACKAGE_ROOT,
		timeout: DEADLINE_MS,
	});
	return { stdout: stdout.trimEnd(), stderr };
}
