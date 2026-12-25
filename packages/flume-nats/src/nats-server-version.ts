import {
	REQUIRED_RELEASE,
	UnsupportedNatsServerError,
} from "./unsupported-nats-server-error";

const RELEASE = /^(\d+)\.(\d+)\./;

export function requireSupportedVersion(version: string): void {
	const release = RELEASE.exec(version);
	if (
		release === null ||
		!isSupported({ major: Number(release[1]), minor: Number(release[2]) })
	) {
		throw new UnsupportedNatsServerError(version);
	}
}

function isSupported({ major, minor }: typeof REQUIRED_RELEASE): boolean {
	if (major !== REQUIRED_RELEASE.major) return major > REQUIRED_RELEASE.major;

	return minor >= REQUIRED_RELEASE.minor;
}
