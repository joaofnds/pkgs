import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeploymentJournal } from "./deployment-journal";

it("reclaims unfinished databases from a dead initializer and preserves a live initializer", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "flume-staging-")));
	try {
		const destination = join(root, "orders");
		const hash = createHash("sha256").update(destination).digest("hex");
		const child = spawnSync(process.execPath, ["-e", ""], { timeout: 2000 });
		expect(child.status).toBe(0);
		const stage = (pid: number) =>
			mkdtempSync(join(root, `.flume-journal-${hash}-${pid}-`));
		const dead = stage(child.pid);
		const live = stage(process.pid);
		writeFileSync(join(dead, "state.sqlite"), "interrupted initialization");

		DeploymentJournal.create(destination, "orders");

		expect(existsSync(dead)).toBe(false);
		expect(existsSync(live)).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
