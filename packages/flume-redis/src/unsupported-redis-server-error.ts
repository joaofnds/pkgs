import { MINIMUM_RELEASE } from "./redis-release";

export type RedisServer = "redis" | "valkey";

export type UnsupportedServerProblem = "older" | "unreadable";

export interface UnsupportedRedisServer {
	readonly server: RedisServer;
	readonly version?: string;
	readonly problem: UnsupportedServerProblem;
}

const NEEDED = `Redis or Valkey ${MINIMUM_RELEASE.major}.${MINIMUM_RELEASE.minor}`;

function describe({ server, version, problem }: UnsupportedRedisServer) {
	if (problem === "older") {
		return `${server} ${version} is older than the ${NEEDED} flume needs`;
	}

	const release =
		version === undefined
			? "no release number"
			: `release "${version}", which is not a release number`;

	return `the ${server} server reports ${release}, so flume cannot tell whether it is ${NEEDED} or later`;
}

export class UnsupportedRedisServerError extends Error {
	readonly server: RedisServer;
	readonly version?: string;
	readonly problem: UnsupportedServerProblem;

	constructor(props: UnsupportedRedisServer) {
		super(describe(props));
		this.name = "UnsupportedRedisServerError";
		this.server = props.server;
		this.version = props.version;
		this.problem = props.problem;
	}
}
