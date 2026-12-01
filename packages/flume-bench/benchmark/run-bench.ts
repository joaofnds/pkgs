import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createClient } from "redis";
import { eventually, LocalBrokerLab } from "../qualification/local-broker-lab";

const storageOverlays = new Map([
	["--controlled-fsync", "qualification/workload-fsync-compose.yaml"],
	["--nats-tmpfs", "qualification/workload-nats-tmpfs-compose.yaml"],
]);

async function run(args: string[]) {
	const overlay = storageOverlays.get(args[0]);
	const command = overlay ? args.slice(1) : args;
	assert.ok(command.length, "A benchmark command is required");
	const lab = await LocalBrokerLab.local();
	const runtimePassword = `bench-${randomUUID()}`;
	const bullPassword = randomUUID();
	process.env.FLUME_BENCH_RUNTIME_PASSWORD = runtimePassword;
	const replicated = process.env.FLUME_WORKLOAD_PROFILE === "replicated";
	assert.ok(
		!overlay || replicated,
		"a storage overlay needs the replicated profile",
	);
	const files = replicated
		? ["qualification/workload-compose.yaml"]
		: ["compose.yaml"];
	if (overlay) files.push(overlay);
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
			compose("port", replicated ? "primary" : "redis", "6379"),
			compose("port", replicated ? "nats-a" : "nats", "4222"),
		]);
		const replica = replicated
			? await compose("port", "replica", "6379")
			: undefined;
		const peers = replicated
			? await Promise.all(
					["nats-a", "nats-b", "nats-c"].map((n) => compose("port", n, "4222")),
				)
			: [nats];
		for (const address of [redis, ...(replica ? [replica] : []), ...peers])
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
			if (replicated) {
				await eventually(async () => {
					const info = await admin.info("replication");
					assert.match(info, /^slave0:.*state=online(?:,|$)/m);
				});
			} else
				await admin.sendCommand([
					"ACL",
					"SETUSER",
					"bull",
					"reset",
					"on",
					`>${bullPassword}`,
					"~bull:bench.bullmq:*",
					"&bull:bench.bullmq:*",
					"+@read",
					"+@write",
					"+@connection",
					"+@scripting",
					"+@transaction",
					"+@pubsub",
					"-@admin",
					"-@dangerous",
					"+info",
					"+client|setname",
					"+client|setinfo",
					"+eval",
					"+evalsha",
					"+script|load",
				]);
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
				...(replica && { FLUME_BENCH_REPLICA: replica }),
				FLUME_BENCH_NATS_PEERS: peers.join(","),
				FLUME_LAB_PASSWORD: lab.password,
				FLUME_BENCH_BULL_PASSWORD: bullPassword,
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
void run(process.argv.slice(2)).catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
