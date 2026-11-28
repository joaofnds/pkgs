import { randomUUID } from "node:crypto";

const command = Bun.argv.slice(2);
const ports = { redis: 6379, nats: 4222 } as const;
const service =
	command[0] === "--isolated" ? command.splice(0, 2)[1] : undefined;
if (service !== undefined && service !== "redis" && service !== "nats")
	throw new Error("Expected an isolated Redis or NATS service");
const env = { ...process.env };
if (service) env.COMPOSE_PROJECT_NAME = `pkgs-test-${service}-${randomUUID()}`;
if (command.length === 0) {
	throw new Error("A command is required");
}

let exitCode = 1;
let signalExitCode = 0;
let child: Bun.Subprocess | undefined;

function interrupt(signal: "SIGINT" | "SIGTERM") {
	signalExitCode = signal === "SIGINT" ? 130 : 143;
	child?.kill(signal);
}

process.on("SIGINT", () => interrupt("SIGINT"));
process.on("SIGTERM", () => interrupt("SIGTERM"));

try {
	child = Bun.spawn(
		["docker", "compose", "up", "-d", "--wait", "--wait-timeout", "60"],
		{
			env,
			stdout: "inherit",
			stderr: "inherit",
			timeout: 120_000,
			killSignal: "SIGKILL",
		},
	);
	exitCode = await child.exited;
	if (service && exitCode === 0 && signalExitCode === 0) {
		child = Bun.spawn(
			["docker", "compose", "port", service, String(ports[service])],
			{
				env,
				stdout: "pipe",
				stderr: "inherit",
				timeout: 5000,
			},
		);
		const [address, status] = await Promise.all([
			new Response(child.stdout as ReadableStream).text(),
			child.exited,
		]);
		if (status !== 0 || !/^127\.0\.0\.1:\d+$/.test(address.trim()))
			throw new Error("The isolated broker must publish one loopback port");
		env.WORKSPACE_TEST_BROKER_URL = `${service}://${address.trim()}`;
		console.log(
			`Test fixture ${env.COMPOSE_PROJECT_NAME} at ${env.WORKSPACE_TEST_BROKER_URL}`,
		);
	}
	if (exitCode === 0 && signalExitCode === 0) {
		child = Bun.spawn(command, {
			env,
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
		});
		exitCode = await child.exited;
	}
} finally {
	child = undefined;
	const stop = Bun.spawn(
		["docker", "compose", "down", ...(service ? ["--volumes"] : [])],
		{
			env,
			stdout: "inherit",
			stderr: "inherit",
			timeout: 30_000,
			killSignal: "SIGKILL",
		},
	);
	const stopCode = await stop.exited;
	if (exitCode === 0) {
		exitCode = stopCode;
	}
}

process.exitCode = signalExitCode || exitCode;
