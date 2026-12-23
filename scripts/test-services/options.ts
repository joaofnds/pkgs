export const SERVICES = ["redis", "nats"] as const;

export type Service = (typeof SERVICES)[number];

/** Servers of one service that no other run shares. */
export interface IsolatedServers {
	readonly service: Service;
	readonly count: number;
}

export interface RunOptions {
	readonly command: readonly string[];
	readonly isolated?: IsolatedServers;
}

export function parseOptions(argv: readonly string[]): RunOptions {
	const options =
		argv[0] === "--isolated" ? isolatedRun(argv) : { command: argv };
	if (options.command.length === 0) throw new Error("A command is required");

	return options;
}

function isolatedRun([, service, ...rest]: readonly string[]): RunOptions {
	if (!isService(service))
		throw new Error("Expected an isolated Redis or NATS service");

	if (rest[0] !== "--servers")
		return { command: rest, isolated: { service, count: 1 } };

	const [, count, ...command] = rest;

	return { command, isolated: { service, count: serverCount(count) } };
}

function isService(name: string | undefined): name is Service {
	return SERVICES.some((service) => service === name);
}

function serverCount(text: string | undefined): number {
	const count = Number(text);
	if (!Number.isInteger(count) || count < 1)
		throw new Error("--servers expects how many servers to start");

	return count;
}
