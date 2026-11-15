const command = Bun.argv.slice(2);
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
			stdout: "inherit",
			stderr: "inherit",
			timeout: 120_000,
			killSignal: "SIGKILL",
		},
	);
	exitCode = await child.exited;
	if (exitCode === 0 && signalExitCode === 0) {
		child = Bun.spawn(command, {
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
		});
		exitCode = await child.exited;
	}
} finally {
	child = undefined;
	const stop = Bun.spawn(["docker", "compose", "down"], {
		stdout: "inherit",
		stderr: "inherit",
		timeout: 30_000,
		killSignal: "SIGKILL",
	});
	const stopCode = await stop.exited;
	if (exitCode === 0) {
		exitCode = stopCode;
	}
}

process.exitCode = signalExitCode || exitCode;
