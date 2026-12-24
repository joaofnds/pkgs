import assert from "node:assert/strict";
import { reportFailure } from "../qualification/failure-report";
import { LocalBrokerLab } from "../qualification/local-broker-lab";
import { WORKLOAD_COMPOSE_FILES } from "../qualification/workload-compose-files";
import { runUntilInterrupted } from "./run-until-interrupted";
import { untilReplicated } from "./until-replicated";

const LOOPBACK_PORT = /^127\.0\.0\.1:\d+$/;

async function run(command: readonly string[]): Promise<void> {
	assert.ok(command.length, "A benchmark command is required");

	const lab = await LocalBrokerLab.local();
	const compose = (...args: string[]) =>
		lab.composeWith(WORKLOAD_COMPOSE_FILES, ...args);

	console.log("Disposable benchmark project", lab.project);

	await using project = new AsyncDisposableStack();

	project.defer(async () => {
		await compose("down", "--volumes", "--rmi", "local", "--timeout", "2");
	});
	await compose("up", "-d", "--wait", "--wait-timeout", "40");

	const redis = await compose("port", "primary", "6379");
	const nats = await compose("port", "nats-a", "4222");

	assert.match(redis, LOOPBACK_PORT);
	assert.match(nats, LOOPBACK_PORT);
	await untilReplicated(lab, redis);

	process.exitCode = await runUntilInterrupted(command, {
		interrupted: lab.interrupted,
		env: {
			...process.env,
			DOCKER_CONTEXT: "",
			DOCKER_HOST: lab.endpoint,
			COMPOSE_PROJECT_NAME: lab.project,
			COMPOSE_FILE: WORKLOAD_COMPOSE_FILES.join(":"),
			FLUME_LAB_PASSWORD: lab.password,
			FLUME_BENCH_REDIS: redis,
			FLUME_BENCH_NATS: nats,
		},
	});
}

void run(process.argv.slice(2)).catch(reportFailure);
