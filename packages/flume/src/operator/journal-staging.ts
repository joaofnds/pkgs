import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

function processExited(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ESRCH";
	}
}

export function stageJournal(destination: string): string {
	const parent = dirname(destination);
	const target = createHash("sha256").update(destination).digest("hex");
	const prefix = `.flume-journal-${target}-`;
	for (const entry of readdirSync(parent, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
		const name = /^(\d{1,10})-[A-Za-z0-9]{6}$/.exec(
			entry.name.slice(prefix.length),
		);
		if (!name || !processExited(Number(name[1]))) continue;
		const path = join(parent, entry.name);
		const files = readdirSync(path, { withFileTypes: true });
		if (
			files.every(
				(file) =>
					file.isFile() &&
					/^(lock|state|evidence)\.sqlite(-journal)?$/.test(file.name),
			)
		)
			rmSync(path, { recursive: true, force: true });
	}
	return mkdtempSync(join(parent, `${prefix}${process.pid}-`));
}
