export const REQUIRED_VERSION = "2.12.3";

export class UnsupportedNatsServerError extends Error {
	readonly required = REQUIRED_VERSION;

	constructor(readonly version: string) {
		super(
			`the NATS server runs version "${version}", and flume needs ${REQUIRED_VERSION} or later`,
		);
		this.name = "UnsupportedNatsServerError";
	}
}
