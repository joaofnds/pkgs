import { randomUUID } from "node:crypto";

const command = Bun.argv.slice(2);
const ports = { redis: 6379, nats: 4222 } as const;
const service =
	command[0] === "--isolated" ? command.splice(0, 2)[1] : undefined;
if (service !== undefined && service !== "redis" && service !== "nats")
	throw new Error("Expected an isolated Redis or NATS service");
const servers =
	service && command[0] === "--servers" ? Number(command.splice(0, 2)[1]) : 1;
if (!Number.isInteger(servers) || servers < 1)
	throw new Error("--servers expects how many servers to start");
const env = { ...process.env };
const label = `pkgs.test-run=${randomUUID()}`;
env.WORKSPACE_TEST_LABEL = label;
if (service) env.COMPOSE_PROJECT_NAME = `pkgs-test-${service}-${randomUUID()}`;
if (command.length === 0) {
	throw new Error("A command is required");
}

let exitCode = 1;
let signalExitCode = 0;
let child: Bun.Subprocess | undefined;

async function publishedUrl(
	service: keyof typeof ports,
	index: number,
): Promise<string> {
	const port = Bun.spawn(
		[
			"docker",
			"compose",
			"port",
			`--index=${index}`,
			service,
			String(ports[service]),
		],
		{ env, stdout: "pipe", stderr: "inherit", timeout: 5000 },
	);
	const [address, status] = await Promise.all([
		new Response(port.stdout).text(),
		port.exited,
	]);
	if (status !== 0 || !/^127\.0\.0\.1:\d+$/.test(address.trim()))
		throw new Error("Each isolated server must publish one loopback port");

	return `${service}://${address.trim()}`;
}

function interrupt(signal: "SIGINT" | "SIGTERM") {
	signalExitCode = signal === "SIGINT" ? 130 : 143;
	child?.kill(signal);
}

async function containersLeft(): Promise<string[]> {
	const list = Bun.spawn(
		["docker", "ps", "--all", "--quiet", "--filter", `label=${label}`],
		{ stdout: "pipe", stderr: "inherit", timeout: 5000 },
	);
	const [ids, status] = await Promise.all([
		new Response(list.stdout as ReadableStream).text(),
		list.exited,
	]);
	if (status !== 0)
		throw new Error("Could not list this run's test containers");
	return ids.split("\n").filter(Boolean);
}

/** A test stops its own containers with TERM and --rm removes them once they exit,
 * so the run waits for that and removes by force only what outlives the wait. */
async function removeTestContainers(): Promise<number> {
	let left = await containersLeft();
	for (
		const deadline = Date.now() + 15_000;
		left.length > 0 && Date.now() < deadline;
		left = await containersLeft()
	)
		await Bun.sleep(250);
	if (left.length === 0) return 0;
	console.error(`Removing test containers that outlived the run: ${left}`);
	return Bun.spawn(["docker", "rm", "--force", "--volumes", ...left], {
		stdout: "ignore",
		stderr: "inherit",
		timeout: 30_000,
		killSignal: "SIGKILL",
	}).exited;
}

process.on("SIGINT", () => interrupt("SIGINT"));
process.on("SIGTERM", () => interrupt("SIGTERM"));

try {
	child = Bun.spawn(
		[
			"docker",
			"compose",
			"up",
			"-d",
			"--wait",
			"--wait-timeout",
			"60",
			...(service ? [`--scale=${service}=${servers}`] : []),
		],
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
		const urls = await Promise.all(
			Array.from({ length: servers }, (_, i) => publishedUrl(service, i + 1)),
		);
		env.WORKSPACE_TEST_BROKER_URLS = urls.join(" ");
		console.log(
			`Test fixture ${env.COMPOSE_PROJECT_NAME} at ${env.WORKSPACE_TEST_BROKER_URLS}`,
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
	const removeCode = await removeTestContainers().catch((error) => {
		console.error(error);
		return 1;
	});
	if (exitCode === 0) exitCode = removeCode;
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
