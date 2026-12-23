import { InfoReply } from "./info-reply";
import { UnsupportedRedisServerError } from "./unsupported-redis-server-error";

interface Release {
	readonly major: number;
	readonly minor: number;
}

const MINIMUM: Release = { major: 7, minor: 2 };
const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;

export function requireSupportedServer(info: string): void {
	const reply = new InfoReply(info);
	const valkey = reply.field("valkey_version");
	const server = valkey === undefined ? "redis" : "valkey";
	const version = valkey ?? reply.field("redis_version");

	const release = version === undefined ? null : RELEASE.exec(version);
	if (release === null)
		throw new UnsupportedRedisServerError({
			server,
			version,
			problem: "unreadable",
		});

	if (!isSupported({ major: Number(release[1]), minor: Number(release[2]) }))
		throw new UnsupportedRedisServerError({
			server,
			version,
			problem: "older",
		});
}

function isSupported({ major, minor }: Release): boolean {
	return (
		major > MINIMUM.major || (major === MINIMUM.major && minor >= MINIMUM.minor)
	);
}
