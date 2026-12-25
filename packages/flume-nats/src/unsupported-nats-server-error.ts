export const REQUIRED_RELEASE = { major: 2, minor: 11 };

export class UnsupportedNatsServerError extends Error {
	readonly required = `${REQUIRED_RELEASE.major}.${REQUIRED_RELEASE.minor}`;

	constructor(readonly version: string) {
		super(
			`the NATS server runs version "${version}", and flume needs ${REQUIRED_RELEASE.major}.${REQUIRED_RELEASE.minor} or later`,
		);
		this.name = "UnsupportedNatsServerError";
	}
}
