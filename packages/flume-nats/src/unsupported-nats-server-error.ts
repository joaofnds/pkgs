export const REQUIRED_VERSION = "2.12.15";

export type UnsupportedVersionProblem =
	"older" | "unreadable" | "loses-streams";

export interface UnsupportedNatsServer {
	readonly version: string;
	readonly problem: UnsupportedVersionProblem;
}

function describe({ version, problem }: UnsupportedNatsServer): string {
	switch (problem) {
		case "older":
			return `NATS ${version} is older than the ${REQUIRED_VERSION} flume needs`;
		case "unreadable":
			return `the NATS server reports version "${version}", which is not a release number, so flume cannot tell whether it is ${REQUIRED_VERSION} or later`;
		case "loses-streams":
			return `NATS ${version} can lose a topic in a cluster, so its servers need a later release`;
	}
}

export class UnsupportedNatsServerError extends Error {
	readonly version: string;
	readonly problem: UnsupportedVersionProblem;

	constructor(props: UnsupportedNatsServer) {
		super(describe(props));
		this.name = "UnsupportedNatsServerError";
		this.version = props.version;
		this.problem = props.problem;
	}
}
