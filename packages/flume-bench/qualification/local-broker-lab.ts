import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
async function localEndpoint() {
	const configured = process.env.DOCKER_CONTEXT
		? undefined
		: process.env.DOCKER_HOST;
	const endpoint =
		configured ||
		(
			await exec(
				"docker",
				["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
				{ timeout: 5000 },
			)
		).stdout.trim();
	assert.ok(
		endpoint.startsWith("unix:///") || endpoint.startsWith("npipe:////./pipe/"),
		"Qualification requires a local Docker socket",
	);
	return endpoint;
}
const interruption = new AbortController();
function interrupt() {
	interruption.abort(new Error("Local qualification interrupted"));
}
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

export class LocalBrokerLab {
	readonly project = `flume-lab-${randomUUID()}`;
	readonly password = `lab-${randomUUID()}`;
	private constructor(readonly endpoint: string) {}
	static async local() {
		return new LocalBrokerLab(await localEndpoint());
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
				signal: args.includes("down") ? undefined : interruption.signal,
			},
		);
		return stdout.trim();
	}

	compose(...args: string[]) {
		return this.docker(
			"compose",
			"-p",
			this.project,
			"-f",
			"qualification/compose.yaml",
			...args,
		);
	}
}
export async function attachedWorkloadProject() {
	const local = await LocalBrokerLab.local();
	const project = process.env.COMPOSE_PROJECT_NAME;
	const file = "qualification/workload-compose.yaml";
	assert.ok(
		project && /^flume-lab-[a-f0-9-]{36}$/.test(project),
		"invalid local workload project",
	);
	assert.equal(process.env.COMPOSE_FILE, file);
	const docker = local.docker.bind(local);
	const compose = (...args: string[]) =>
		docker("compose", "-p", project, "-f", file, ...args);
	async function port(service: string, internal: number) {
		const published = await compose("port", service, String(internal));
		assert.match(published, /^127\.0\.0\.1:\d+$/);
		return published;
	}
	return { compose, docker, port };
}

export async function eventually<T>(observation: () => Promise<T>): Promise<T> {
	const deadline = performance.now() + 30_000;
	for (;;) {
		try {
			return await observation();
		} catch (error) {
			interruption.signal.throwIfAborted();
			if (performance.now() >= deadline) throw error;
			await delay(150);
		}
	}
}
