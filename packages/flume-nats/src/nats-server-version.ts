import {
	REQUIRED_VERSION,
	UnsupportedNatsServerError,
} from "./unsupported-nats-server-error";

const RELEASE = /^(\d+)\.(\d+)\.(\d+)/;

const REQUIRED = REQUIRED_VERSION.split(".").map(Number);

export function requireSupportedVersion(version: string): void {
	const release = RELEASE.exec(version);
	if (release === null || !isSupported(release.slice(1).map(Number))) {
		throw new UnsupportedNatsServerError(version);
	}
}

function isSupported(release: readonly number[]): boolean {
	const differing = REQUIRED.findIndex(
		(part, index) => part !== release[index],
	);
	if (differing === -1) return true;

	return release[differing] > REQUIRED[differing];
}
