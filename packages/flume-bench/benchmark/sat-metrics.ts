// Backend CPU sampling via `docker stats`, uniform across redis / nats so the
// saturation harness attributes the bottleneck without per-server stat
// backends. Client CPU is read in the orchestrator via process.cpuUsage()
// (process-wide on this platform, so it already covers the worker threads).

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const pexecFile = promisify(execFile);
const dockerLimits = {
	timeout: 10_000,
	killSignal: "SIGKILL" as const,
	maxBuffer: 16 * 1024,
};

export function resolveContainer(service: string): string {
	const id = execFileSync(
		"docker",
		["compose", "ps", "-q", service],
		dockerLimits,
	)
		.toString()
		.trim();
	if (id === "") {
		throw new Error(
			`no container for compose service "${service}" — is it up?`,
		);
	}
	return id;
}

// CPUPerc is "523.45%" where 100% == one core, so /100 yields cores in use.
// --no-stream samples one ~1s CPU delta on the daemon, off the event loop.
export async function sampleContainerCores(
	containerId: string,
	signal: AbortSignal,
): Promise<number> {
	const { stdout } = await pexecFile(
		"docker",
		["stats", "--no-stream", "--format", "{{.CPUPerc}}", containerId],
		{ ...dockerLimits, signal },
	);
	const pct = Number.parseFloat(stdout.trim().replace("%", ""));
	if (!Number.isFinite(pct))
		throw new Error(`invalid Docker CPU reading: ${stdout.trim()}`);
	return pct / 100;
}
