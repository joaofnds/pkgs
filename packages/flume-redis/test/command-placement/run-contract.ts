import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function runContract(): Promise<void> {
	await run("bun", ["test", "--timeout=20000", "./test/contract.test.ts"], {
		cwd: join(import.meta.dirname, "..", ".."),
	});
}
