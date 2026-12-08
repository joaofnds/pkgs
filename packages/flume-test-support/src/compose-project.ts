import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const LOOPBACK_PORT = /^127\.0\.0\.1:\d+$/;

export interface ComposeProjectOptions {
	readonly file: string;
	readonly name: string;
}

/** A Docker Compose project of its own, started from one file and removed with its volumes. */
export class ComposeProject implements AsyncDisposable {
	private readonly file: string;
	private readonly name: string;

	private constructor(options: ComposeProjectOptions) {
		this.file = options.file;
		this.name = options.name;
	}

	static async up(options: ComposeProjectOptions): Promise<ComposeProject> {
		const project = new ComposeProject(options);
		try {
			await project.compose("up", "-d", "--wait", "--wait-timeout", "60");
		} catch (error) {
			await project[Symbol.asyncDispose]();
			throw error;
		}
		return project;
	}

	/** Docker publishes a restarted service on a new port, so read the address after each start. */
	async address(service: string, port: number): Promise<string> {
		const address = await this.compose("port", service, String(port));
		if (!LOOPBACK_PORT.test(address))
			throw new Error(`${service} publishes no loopback port: ${address}`);

		return address;
	}

	async pause(service: string): Promise<void> {
		await this.compose("pause", service);
	}

	async unpause(service: string): Promise<void> {
		await this.compose("unpause", service);
	}

	/** Kills a service at once, so it has no chance to shut down. */
	async kill(service: string): Promise<void> {
		await this.compose("kill", service);
	}

	/** The code the service's container last exited with. */
	async exitCode(service: string): Promise<number> {
		const code = await this.compose(
			"ps",
			"--all",
			"--format",
			"{{.ExitCode}}",
			service,
		);
		if (!/^\d+$/.test(code))
			throw new Error(`${service} reports no exit code: ${code}`);

		return Number(code);
	}

	async stop(service: string): Promise<void> {
		await this.compose("stop", "--timeout", "1", service);
	}

	/** Starts a stopped service with the volumes it stopped with, and waits until it reports healthy. */
	async start(service: string): Promise<void> {
		await this.compose("up", "-d", "--wait", "--wait-timeout", "60", service);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.compose("down", "--volumes", "--timeout", "1");
	}

	private async compose(...args: string[]): Promise<string> {
		const { stdout } = await exec(
			"docker",
			["compose", "-p", this.name, "-f", this.file, ...args],
			{ timeout: 120_000 },
		);
		return stdout.trim();
	}
}
