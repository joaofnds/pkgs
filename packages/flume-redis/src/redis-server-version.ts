import { UnsupportedRedisServerError } from "./unsupported-redis-server-error";

const MINIMUM = { major: 7, minor: 2 };
const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;

export function requireSupportedServer(info: string): void {
	const valkey = infoField(info, "valkey_version");
	const server = valkey === undefined ? "redis" : "valkey";
	const version = valkey ?? infoField(info, "redis_version");

	const release = version === undefined ? null : RELEASE.exec(version);
	if (release === null)
		throw new UnsupportedRedisServerError({
			server,
			version,
			problem: "unreadable",
		});
	if (!isSupported(Number(release[1]), Number(release[2])))
		throw new UnsupportedRedisServerError({
			server,
			version,
			problem: "older",
		});
}

function infoField(info: string, name: string): string | undefined {
	const prefix = `${name}:`;
	const line = info.split(/\r?\n/).find((entry) => entry.startsWith(prefix));
	return line?.slice(prefix.length);
}

function isSupported(major: number, minor: number): boolean {
	return (
		major > MINIMUM.major || (major === MINIMUM.major && minor >= MINIMUM.minor)
	);
}
