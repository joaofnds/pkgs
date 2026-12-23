import { spawn } from "node:child_process";
import { once } from "node:events";

/** Runs the command to its end and returns its exit code. An operator's interrupt reaches the command, which ends as it would on its own. */
export async function runUntilInterrupted(
	[command, ...args]: readonly string[],
	{
		env,
		interrupted,
	}: { readonly env: NodeJS.ProcessEnv; readonly interrupted: AbortSignal },
): Promise<number> {
	interrupted.throwIfAborted();

	const child = spawn(command, args, { stdio: "inherit", env });
	const interrupt = () => child.kill("SIGINT");

	interrupted.addEventListener("abort", interrupt, { once: true });
	try {
		const [code] = await once(child, "exit");

		return typeof code === "number" ? code : 1;
	} finally {
		interrupted.removeEventListener("abort", interrupt);
	}
}
