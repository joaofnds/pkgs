import { MINIMUM_RELEASE } from "./redis-release";

export type RedisServer = "redis" | "valkey";

export type UnsupportedServerProblem =
	"older" | "unreadable" | "cluster" | "sentinel";

export interface UnsupportedRedisServer {
	readonly server: RedisServer;
	readonly version?: string;
	readonly problem: UnsupportedServerProblem;
}

const NEEDED = `Redis or Valkey ${MINIMUM_RELEASE.major}.${MINIMUM_RELEASE.minor}`;

function describe({ server, version, problem }: UnsupportedRedisServer) {
	switch (problem) {
		case "older":
			return `${server} ${version} is older than the ${NEEDED} flume needs`;
		case "cluster":
			return `the ${server} server runs in cluster mode, which flume does not support: give it a server with cluster mode disabled`;
		case "sentinel":
			return `the ${server} server is a Sentinel, which holds no events: give flume an address that leads to the primary it watches`;
		case "unreadable":
			return `the ${server} server reports ${releaseOf(version)}, so flume cannot tell whether it is ${NEEDED} or later`;
	}
}

function releaseOf(version: string | undefined) {
	if (version === undefined) return "no release number";

	return `release "${version}", which is not a release number`;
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
