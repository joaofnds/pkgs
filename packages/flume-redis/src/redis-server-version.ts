import { UnsupportedRedisServerError } from "./unsupported-redis-server-error";

const MINIMUM = { major: 7, minor: 2 };
const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;

export function requireSupportedServer(info: string): void {
	const valkey = infoField(info, "valkey_version");
	const server = valkey === undefined ? "redis" : "valkey";
	const version = valkey ?? infoField(info, "redis_version");

	if (version === undefined || !isSupported(version))
		throw new UnsupportedRedisServerError({ server, version });
}

function infoField(info: string, name: string): string | undefined {
	const prefix = `${name}:`;
	const line = info.split(/\r?\n/).find((entry) => entry.startsWith(prefix));
	return line?.slice(prefix.length);
}

function isSupported(version: string): boolean {
	const release = RELEASE.exec(version);
	if (release === null) return false;

	const major = Number(release[1]);
	const minor = Number(release[2]);
	return (
		major > MINIMUM.major || (major === MINIMUM.major && minor >= MINIMUM.minor)
	);
}
