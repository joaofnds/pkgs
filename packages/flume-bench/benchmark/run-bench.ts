import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createClient } from "redis";
import { reportFailure } from "../qualification/failure-report";
import { eventually, LocalBrokerLab } from "../qualification/local-broker-lab";

async function run(command: string[]) {
	assert.ok(command.length, "A benchmark command is required");
	const lab = await LocalBrokerLab.local();
	const files = [
		"qualification/workload-compose.yaml",
		"qualification/workload-storage-compose.yaml",
	];
	const compose = (...args: string[]) =>
		lab.docker(
			"compose",
			"-p",
			lab.project,
			...files.flatMap((file) => ["-f", file]),
			...args,
		);

	console.log("Disposable benchmark project", lab.project);
	let interrupted: NodeJS.Signals | undefined;
	let child: ReturnType<typeof spawn> | undefined;
	const stop = (signal: NodeJS.Signals) => {
		interrupted = signal;
		child?.kill(signal);
	};

	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	try {
		await compose("up", "-d", "--wait", "--wait-timeout", "40");
		const [redis, nats] = await Promise.all([
			compose("port", "primary", "6379"),
			compose("port", "nats-a", "4222"),
		]);

		for (const address of [redis, nats])
			assert.match(address, /^127\.0\.0\.1:\d+$/);
		const admin = createClient({
			url: `redis://${redis}`,
			password: lab.password,
			RESP: 2,
			socket: {
				connectTimeout: 1000,
				reconnectStrategy: (attempt) => (attempt < 10 ? 100 : false),
			},
		});

		admin.on("error", () => {});
		try {
			await admin.connect();
			await eventually(async () => {
				const info = await admin.info("replication");
				assert.match(info, /^slave0:.*state=online(?:,|$)/m);
			});
		} finally {
			if (admin.isOpen) await admin.close();
		}
		if (interrupted) throw new Error("Benchmark interrupted");

		child = spawn(command[0], command.slice(1), {
			stdio: "inherit",
			env: {
				...process.env,
				DOCKER_CONTEXT: "",
				DOCKER_HOST: lab.endpoint,
				COMPOSE_PROJECT_NAME: lab.project,
				COMPOSE_FILE: files.join(":"),
				FLUME_LAB_PASSWORD: lab.password,
				FLUME_BENCH_REDIS: redis,
				FLUME_BENCH_NATS: nats,
			},
		});
		const [code] = await once(child, "exit");

		process.exitCode = typeof code === "number" ? code : 1;
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		await compose("down", "--volumes", "--rmi", "local", "--timeout", "2");
	}
}
void run(process.argv.slice(2)).catch(reportFailure);
