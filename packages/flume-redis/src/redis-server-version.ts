import { InfoReply } from "./info-reply";
import { MINIMUM_RELEASE, RedisRelease } from "./redis-release";
import { UnsupportedRedisServerError } from "./unsupported-redis-server-error";

const RELEASE = /^(\d+)\.(\d+)\.\d+$/;

export function requireSupportedServer(info: string): void {
	const reply = new InfoReply(info);
	const valkey = reply.maybeField("valkey_version");
	const server = valkey === undefined ? "redis" : "valkey";
	const version = valkey ?? reply.maybeField("redis_version");

	const mode =
		reply.maybeField("redis_mode") ?? reply.maybeField("server_mode");
	if (mode === "cluster" || mode === "sentinel") {
		throw new UnsupportedRedisServerError({ server, version, problem: mode });
	}

	const [, major, minor] = RELEASE.exec(version ?? "") ?? [];
	if (major === undefined || minor === undefined) {
		throw new UnsupportedRedisServerError({
			server,
			version,
			problem: "unreadable",
		});
	}

	if (!isSupported({ major: Number(major), minor: Number(minor) })) {
		throw new UnsupportedRedisServerError({
			server,
			version,
			problem: "older",
		});
	}
}

function isSupported({ major, minor }: RedisRelease): boolean {
	if (major !== MINIMUM_RELEASE.major) return major > MINIMUM_RELEASE.major;

	return minor >= MINIMUM_RELEASE.minor;
}
