import { ServerInfo } from "@nats-io/transport-node";
import {
	REQUIRED_VERSION,
	UnsupportedNatsServerError,
} from "./unsupported-nats-server-error";

const RELEASE = /^(\d+)\.(\d+)\.(\d+)/;

const REQUIRED = REQUIRED_VERSION.split(".").map(Number);

const LOSING_STREAMS: readonly string[] = ["2.12.14", "2.14.4"];

export function requireSupportedVersion({
	version,
	cluster,
}: Pick<ServerInfo, "version" | "cluster">): void {
	const release = RELEASE.exec(version);
	if (release === null) {
		throw new UnsupportedNatsServerError({ version, problem: "unreadable" });
	}

	if (!isSupported(release.slice(1).map(Number))) {
		throw new UnsupportedNatsServerError({ version, problem: "older" });
	}

	if (cluster !== undefined && LOSING_STREAMS.includes(version)) {
		throw new UnsupportedNatsServerError({ version, problem: "loses-streams" });
	}
}

function isSupported(release: readonly number[]): boolean {
	const differing = REQUIRED.findIndex(
		(part, index) => part !== release[index],
	);
	if (differing === -1) return true;

	return release[differing] > REQUIRED[differing];
}
