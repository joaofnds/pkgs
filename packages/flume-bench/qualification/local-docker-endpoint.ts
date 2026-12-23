import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function localDockerEndpoint(): Promise<string> {
	const { DOCKER_CONTEXT, DOCKER_HOST } = process.env;
	const endpoint =
		DOCKER_HOST && !DOCKER_CONTEXT ? DOCKER_HOST : await contextEndpoint();

	assert.ok(
		endpoint.startsWith("unix:///") || endpoint.startsWith("npipe:////./pipe/"),
		"Qualification requires a local Docker socket",
	);

	return endpoint;
}

async function contextEndpoint(): Promise<string> {
	const { stdout } = await exec(
		"docker",
		["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
		{ timeout: 5000 },
	);

	return stdout.trim();
}
