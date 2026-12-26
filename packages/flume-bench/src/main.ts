import { cpus } from "node:os";
import process, { argv, exit, stdout, version } from "node:process";
import { inspect } from "node:util";

import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { untilAborted } from "@joaofnds/flume/adapter";

import { backlogDrain } from "./backlog-drain";
import { startServers } from "./replicated-servers";
import { speed } from "./speed";
import { steadyLoad } from "./steady-load";

const FLEET = { leaseMs: 30_000, drainWithinMs: 120_000 };
const STEADY_LOAD = { ...FLEET, eventsPerSecond: 200, forMs: 60_000 };
const BACKLOG = { ...FLEET, events: 10_000 };
const SPEED = { events: 100_000, withinMs: 120_000 };

async function runOn(adapter: string, interrupted: AbortSignal): Promise<void> {
	const clock = new SystemClock();
	const random = new SystemRandom();

	await using servers = await startServers(adapter, random);
	const controls = { clock, random, broker: servers.broker };
	const measured = async (run: string, report: Promise<object>) =>
		print(run, await untilAborted(report, interrupted));

	print("machine", {
		cores: cpus().length,
		cpu: cpus()[0].model,
		node: version,
	});
	await measured(
		"steady load",
		steadyLoad({ ...controls, ...STEADY_LOAD, topic: "steady-load" }),
	);
	await measured(
		"backlog drain",
		backlogDrain({ ...controls, ...BACKLOG, topic: "backlog-drain" }),
	);
	await measured("speed", speed({ ...controls, ...SPEED, topic: "speed" }));
}

/** Keeps listening, since Nx passes on a second signal while the servers are being removed. */
function interruption(): AbortSignal {
	const interrupted = new AbortController();

	for (const signal of ["SIGINT", "SIGTERM"]) {
		process.on(signal, () =>
			interrupted.abort(new Error(`the run was ended by ${signal}`)),
		);
	}

	return interrupted.signal;
}

function print(name: string, value: unknown): void {
	stdout.write(`${name}: ${inspect(value)}\n`);
}

try {
	await runOn(argv[2] ?? "", interruption());
} catch (error) {
	print("failed", error);
	exit(1);
}
