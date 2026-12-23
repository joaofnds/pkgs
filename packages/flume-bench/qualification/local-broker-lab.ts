import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { interruption } from "./interruption";
import { localDockerEndpoint } from "./local-docker-endpoint";

const exec = promisify(execFile);

export class LocalBrokerLab {
	readonly project = `flume-lab-${randomUUID()}`;
	readonly password = `lab-${randomUUID()}`;
	readonly endpoint: string;
	readonly interrupted: AbortSignal;

	private constructor(props: {
		readonly endpoint: string;
		readonly interrupted: AbortSignal;
	}) {
		this.endpoint = props.endpoint;
		this.interrupted = props.interrupted;
	}

	static async local(): Promise<LocalBrokerLab> {
		return new LocalBrokerLab({
			endpoint: await localDockerEndpoint(),
			interrupted: interruption(),
		});
	}

	compose(...args: string[]): Promise<string> {
		return this.composeWith(["qualification/compose.yaml"], ...args);
	}

	composeWith(files: readonly string[], ...args: string[]): Promise<string> {
		return this.docker(
			"compose",
			"-p",
			this.project,
			...files.flatMap((file) => ["-f", file]),
			...args,
		);
	}

	async docker(...args: string[]): Promise<string> {
		const { stdout } = await exec(
			"docker",
			["--host", this.endpoint, ...args],
			{
				env: {
					...process.env,
					DOCKER_CONTEXT: "",
					DOCKER_HOST: "",
					FLUME_LAB_PASSWORD: this.password,
				},
				timeout: 60_000,
				signal: args.includes("down") ? undefined : this.interrupted,
			},
		);

		return stdout.trim();
	}
}
